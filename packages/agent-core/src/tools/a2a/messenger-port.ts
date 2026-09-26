// The narrow boundary `message_agent` depends on. agent-core stays free of
// SQLite, of the runtime service and of every process module for the same reason
// it stays node:fs-free: this file is TYPES ONLY, and a composition injects the
// concrete delivery service.
//
// The split is where the safety properties live, exactly as it is for
// `shell.run` and `execute_capability`. The PORT resolves the recipient, writes
// the pair thread and enqueues the recipient's run; it makes no decision about
// whether the SENDER was allowed to speak — that is the gate's, upstream of
// here. The TOOL owns the model-facing shape, the permission surface and the
// refusal vocabulary, and hands the port a fully-validated request. Neither half
// can widen the other: the port cannot invent a sender, and the tool cannot
// reach another agent's inbox.

import type { EffectIntentSlot } from '../../jobs/effect-slot.js';

/**
 * Advisory provenance for the message row: WHERE the send came from.
 *
 * Nullable at the source rather than optional-and-forgotten. `agent_thread_messages`
 * carries no foreign key into runs or tasks (a message outlives the run that
 * sent it), so this is a deep-link handle for a transcript pill and never a
 * correctness input.
 */
export interface AgentMessageProvenance {
  readonly taskId: string;
  /** The PRODUCT run id (`runs.id`), which is what a footprint and a pill key off. */
  readonly runId: string;
}

/**
 * A file the sender hands over with a message (L5-5). Either a file this
 * agent's task WROTE (by path: the delivery pins its bytes as a registered
 * version at send time), or a version already registered to this agent (by
 * artifact id and version, as a publication receipt names it).
 *
 * Handing over is a read grant on that EXACT version, never a copy and never
 * access to the sender's folders. Only a version the sender itself produced can
 * be handed over; the delivery refuses anything else.
 */
export type AgentMessageAttachmentRequest =
  | {
      readonly path: string;
      /**
       * What THIS run last wrote or read at `path` (the content hash its file
       * receipts hold), bound from trusted gate state and never from tool
       * input; null when the run holds no receipt. The delivery refuses a file
       * whose bytes no longer match: someone else's edit is never pinned as the
       * sender's version.
       */
      readonly expectedContentHash: string | null;
    }
  | { readonly artifactId: string; readonly version: number };

/** A fully-validated send. Nothing here is re-validated downstream. */
export interface AgentMessageDeliveryRequest {
  /**
   * Trusted per-tool-call identity. Production derives it from the runtime run
   * and AI SDK tool-call id.
   */
  readonly deliveryKey: string;
  /** The run's trusted identity — never anything the model wrote. */
  readonly fromAgentId: string;
  /** The recipient AS THE SENDER NAMED IT: a roster name or an agent id. */
  readonly toAgent: string;
  readonly body: string;
  /** Whether the sender wants an answer back in the thread. */
  readonly expectReply: boolean;
  readonly provenance: AgentMessageProvenance | null;
  /** Files handed over with the message; absent or empty for a plain message. */
  readonly attachments?: readonly AgentMessageAttachmentRequest[];
  /**
   * The sender's RUNTIME run, from trusted state (the delivery scope). It is
   * what places the send in a chain of asks, and what tells a reply sent back
   * to an asker (Q3) from a new message (L8-1).
   */
  readonly senderRunId?: string;
  /**
   * L8-1 `request_from_agent`: the asker's job waits for this delivery's
   * answer, up to the deadline. Absent for `message_agent`.
   */
  readonly request?: {
    readonly deadlineMinutes: number;
    /** The call's C1 slot (null: the run holds no episode), from the runtime. */
    readonly effectSlot: EffectIntentSlot | null;
  };
}

/**
 * Why a delivery did not happen. Each implies a different next move for the
 * model, which is the whole reason they are apart (F-03 one tool later):
 *
 * - `unknown_agent`     — no agent by that name or id. Pick one from the list
 *                         the refusal carries.
 * - `ambiguous_agent`   — more than one agent answers to that name. Kept apart
 *                         from `unknown_agent` because "no such agent" would be
 *                         a lie, and because guessing one is the one outcome
 *                         nobody could audit: the wrong colleague would be
 *                         started and both desks would report it as intended.
 *                         Address the intended one by its id.
 * - `self_message`      — an agent addressed itself. There is no thread to
 *                         hold that, and the store refuses the pair; the next
 *                         move is to just do the thing.
 * - `recipient_paused`  — the agent exists and is paused, so nothing would run.
 *                         Tell the user rather than retry.
 * - `hop_limit`         — this pair has said too much in the last hour
 *                         (`A2A_DELIVERY_LIMITS`). Stop and report, because
 *                         retrying is exactly the loop the bound exists to cut.
 * - `recipient_unready`  — the agent exists, is not paused, and STILL cannot be
 *                         started: its configured model is not available on
 *                         this machine (no connection for its provider, or the
 *                         pair has left the catalog). Detected BEFORE anything
 *                         durable is written, so nothing is recorded and the
 *                         next move is a sentence to the user naming the fix.
 *                         Kept apart from `delivery_failed`, which means the
 *                         opposite about the record.
 * - `attachment_unavailable` — a file named for hand-over is not one this
 *                         agent produced (or no longer exists), so NOTHING was
 *                         sent. Only the person can share someone else's file.
 * - `delivery_failed`   — the message is recorded in the pair thread and the
 *                         recipient's run could NOT be started, so nobody will
 *                         act on it. Nothing on the model's side is wrong, and
 *                         the sentence says both halves rather than claiming
 *                         nothing happened.
 */
export type AgentMessageRefusal =
  | 'unknown_agent'
  | 'ambiguous_agent'
  | 'self_message'
  | 'recipient_paused'
  | 'recipient_unready'
  | 'hop_limit'
  | 'attachment_unavailable'
  | 'delivery_failed'
  /** L8-1: the chain of asks this one would join has used its hop budget. */
  | 'chain_budget'
  /** L8-1: the recipient is already waiting on an answer further up this chain. */
  | 'chain_cycle'
  /** L8-1: this job is already waiting on a colleague; ask one at a time. */
  | 'already_waiting';

/**
 * What the delivery service did.
 *
 * `delivered: true` means the message is DURABLE and the recipient's run is
 * enqueued — not that the recipient has answered. The reply lands in the pair
 * thread whenever that run settles, which is minutes away at best, so the tool's
 * note says so rather than letting the model wait for a value that never comes.
 */
export type AgentMessageDelivery =
  | {
      readonly delivered: true;
      readonly threadId: string;
      /** The recipient's roster name, for the sentence the model reads. */
      readonly recipientName: string;
      /** Echoed back so the note can promise a reply only when one was asked for. */
      readonly replyExpected: boolean;
      /** The delivery's durable id; a request's answer resumes the job by it (L8-1). */
      readonly deliveryId?: string;
      /**
       * Q3 (L8-1): the message went to the agent whose request this run is
       * answering, so it was recorded as the reply and started nothing.
       */
      readonly asReply?: true;
    }
  | {
      readonly delivered: false;
      readonly refusal: AgentMessageRefusal;
      /** Present when the pair thread exists — a `hop_limit` still has one. */
      readonly threadId: string | null;
      /**
       * Roster names the sender COULD have meant, carried only on
       * `unknown_agent`. Named here rather than baked into the refusal sentence
       * for the reason the shell allowlist is: the message is a compile-time
       * constant and the roster is not, so a sentence carrying it would go stale
       * the moment an agent is renamed.
       */
      readonly knownAgents?: readonly string[];
      /**
       * ONE short clause naming the concrete obstacle, when the port knows one
       * the constant sentence cannot carry — "its model provider (Anthropic) is
       * not connected", say. Carried separately for the same reason
       * {@link knownAgents} is: the refusal notes are compile-time constants and
       * this is workspace state.
       *
       * A drive on 2026-08-14 watched a message to the built-in Assistant fail
       * because that agent still pointed at a provider the machine had no key
       * for; every trace of the cause was inside a `delivery_failed` with no
       * detail, so the sender could only say "could not be started" and nobody
       * — model or user — could act on it.
       */
      readonly reason?: string;
      /** `already_waiting` (L8-1): the colleague the job already waits on, by name. */
      readonly waitingOn?: string;
    };

/** The delivery boundary injected into `message_agent`. */
export interface AgentMessengerPort {
  deliver(request: AgentMessageDeliveryRequest): Promise<AgentMessageDelivery>;
}
