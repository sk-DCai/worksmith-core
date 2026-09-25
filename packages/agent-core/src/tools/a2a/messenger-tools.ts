// `message_agent` — the eighth tool, and the first one that starts someone
// else's work.
//
// WHAT THE GRANT MODEL PROMISES HERE. Nothing about the SEND, and everything
// about what follows it, and the split is the whole design (D-A5/D-A13). A
// message reaches its recipient by enqueueing a NORMAL run for that agent: the
// recipient's own model, persona, posture, rules and folder grants apply to
// every step it then takes, at the moment it takes them. So the authority a
// sender gains by messaging a peer is exactly zero — it can ask, and the
// recipient's own gate answers. That is why the send itself is allow-by-default
// (permission-keys.ts) while everything downstream of it stays gated.
//
// WHY NOT A SUBAGENT. Delegation is isolation-shaped: a child with narrowed
// authority whose result returns into the parent's work. That is a different
// thing from this. A2A is messaging-shaped — the recipient is a PEER with its own identity,
// its own durable history and its own permissions, the exchange is auditable
// from both sides afterwards, and the reply is asynchronous. Reusing the
// delegation path would have made the recipient a function call wearing another
// agent's name, with the sender's permissions.
//
// WHY THE RESULT DOES NOT CARRY THE REPLY. A reply requires the recipient's run
// to be claimed, executed, possibly suspended at an approval card and resumed —
// minutes at best, and unbounded at worst. Blocking a tool call on that would
// hold a model turn open across a human decision. The tool therefore returns
// once the message is DURABLE and the run is enqueued, and says so plainly; the
// reply lands in the pair thread, which both agents' desks read — and which the
// sender's next turn is handed as context (`pair-reply-context.ts`), so the
// agent that asked can relay the answer when the user comes back for it.

import { A2A_LIMITS } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { HandoverReadPort } from './handover-port.js';
import { buildHandoverReadTools } from './handover-tools.js';
import type {
  AgentMessageProvenance,
  AgentMessageRefusal,
  AgentMessengerPort,
} from './messenger-port.js';
import { A2A_MESSAGE_PERMISSION_KEY, MESSAGE_AGENT_TOOL_NAME } from './permission-keys.js';
import { summarizeAgentMessage } from './summaries.js';

/** The most files one message may hand over. */
export const A2A_ATTACHMENT_LIMIT = 8;

/**
 * `toAgent`, `message`, and an optional `expectReply`.
 *
 * No `from`: the sender is the run's trusted identity, bound at tool-build time
 * from the gate's own per-run state. A model-settable sender would let one agent
 * write into a thread as another and have both desks report it as fact — the
 * exact shape of forgery the pair thread exists to make impossible.
 *
 * No `threadId` either. There is one thread per PAIR, derived from the two
 * identities, so a thread the model could name is a thread it could name wrongly.
 */
const messageAgentInputSchema = z
  .object({
    toAgent: z.string().min(1).max(A2A_LIMITS.recipientCharacters),
    message: z.string().min(1).max(A2A_LIMITS.bodyCharacters),
    /**
     * Whether an answer is wanted. It shapes the RECIPIENT's instruction, not
     * whether the recipient runs: a message has to reach the agent either way,
     * and an agent that answers anyway still has its words recorded. Absent
     * means yes, because the overwhelmingly common case is a question.
     */
    expectReply: z.boolean().optional(),
    /**
     * Files to hand over with the message (L5-5): a file this agent wrote, by
     * its absolute path, or a version already registered to it, by id. Each
     * becomes a read grant on that EXACT version for the recipient; nothing is
     * copied and no folder is shared.
     */
    attachments: z
      .array(
        z.union([
          z
            .object({
              // A regex, never `.refine`: a refinement is opaque to the resume
              // fingerprint, so the tool hashed differently in every process and
              // an approval resumed after a restart was refused as changed.
              path: z.string().min(1).max(4096).regex(/^\//u, 'must be an absolute path'),
            })
            .strict(),
          z
            .object({
              artifactId: z.string().min(1).max(128),
              version: z.number().int().positive(),
            })
            .strict(),
        ])
      )
      .max(A2A_ATTACHMENT_LIMIT)
      .optional(),
  })
  .strict();

type MessageAgentInput = z.infer<typeof messageAgentInputSchema>;

/**
 * Who is sending, resolved from trusted state rather than from tool input.
 *
 * `provenance` is a FUNCTION, not a value, for the reason the capability catalog
 * is (F-13): the tool set is built once per turn and then executes many calls,
 * while the run identity a message should be stamped with is resolved from live
 * gate state. A snapshot taken at build time would stamp a resumed call with the
 * wrong run — or, worse, with a run that had not been created yet.
 */
export interface AgentMessageSender {
  readonly agentId: string;
  readonly provenance?: () => AgentMessageProvenance | null;
  /** Trusted runtime-run scope used with the SDK tool-call id for retries. */
  readonly deliveryScope?: () => string | null;
  /**
   * What this run last observed at a path (its file receipts), for handing a
   * file over (L5-5). A function for F-13's reason: it must answer for the call
   * being executed, not for the moment the tool set was built.
   */
  readonly observedContent?: (path: string) => string | null | undefined;
}

/** Runtime-only context threaded into {@link buildAgentMessengerTools}. */
export interface AgentMessengerToolContext {
  readonly messenger: AgentMessengerPort;
  readonly sender: AgentMessageSender;
  /**
   * Reads versions handed over to THIS run's agent (L5-5). Bound by
   * composition to the running agent; `read_handover` exists only when wired.
   */
  readonly handover?: HandoverReadPort;
}

/**
 * The model-facing description. It states the four things a model would
 * otherwise assume wrongly — that the answer comes back here, that the recipient
 * is a subordinate, that it can address itself, and that the peer's words are
 * authoritative — because each wrong assumption costs a whole turn.
 */
const MESSAGE_AGENT_DESCRIPTION = `Send a message to another agent in this workspace, by its name. The other agent starts its own piece of work to handle it, under its own model and its own permissions — it is a colleague, not a helper you control, and it may refuse. The answer does NOT come back here: this returns as soon as the message is delivered, and the other agent's reply is written into the shared thread between the two of you. That thread is shown to you at the start of your next turn, so the user can ask you later what the other agent said. You cannot message yourself. Use this to ask for something that is genuinely another agent's job, not to split up your own work. To hand over a file you wrote, list it in attachments by its absolute path: the other agent can then read that exact version of it, and nothing else of yours.`;

/**
 * The sentence the model reads for each refusal. Compile-time constants: these
 * ride back as an ordinary result field rather than through the safe-tool-error
 * catalog, because a refused delivery is a normal outcome of a tool that
 * SUCCEEDED at deciding — nothing broke, and `{delivered:false}` says so without
 * asking the sanitizer to make an exception.
 */
const REFUSAL_NOTES: Readonly<Record<AgentMessageRefusal, string>> = {
  unknown_agent:
    'No agent in this workspace has that name, so nothing was sent. Use one of the names listed here, or tell the user the agent they meant does not exist.',
  ambiguous_agent:
    'More than one agent answers to that name, so nothing was sent rather than guessing which colleague you meant. Say which one, using the exact id shown in the list.',
  self_message:
    'That is this agent’s own name, and an agent cannot message itself. Do the work directly instead.',
  recipient_paused:
    'That agent is paused, so it would never pick the message up. Nothing was sent — tell the user it needs to be resumed first.',
  recipient_unready:
    'That agent cannot start work right now — its model is not available on this machine — so nothing was sent and nothing was recorded. Do not try again: tell the user which agent it was and that its model needs setting up in that agent’s settings.',
  attachment_unavailable:
    'Nothing was sent: a file in attachments is not one this agent made, or it no longer exists. You can only hand over files you wrote yourself. If the user wants someone else’s file shared, ask the user to share it.',
  hop_limit:
    'You and that agent have exchanged too many messages in the last hour, so this one was not sent. Stop here and report what you have; sending again will be refused the same way.',
  delivery_failed:
    'The message was recorded in the thread you share, but that agent could not be started, so nobody is acting on it. Do not try again — tell the user this agent could not reach that one.',
};

const DELIVERED_WITH_REPLY = (recipient: string): string =>
  `Delivered to ${recipient}, which is now working on it. The answer is not returned here: ${recipient}'s reply is written into the thread the two of you share, and that thread is shown to you at the start of your next turn. Finish what you can without it, and tell the user the answer will be with you the next time they message you.`;

const DELIVERED_NO_REPLY = (recipient: string): string =>
  `Delivered to ${recipient}, which is now working on it. You did not ask for an answer, so do not wait for one; anything ${recipient} says is recorded in the thread the two of you share.`;

export function buildAgentMessengerTools(ctx: AgentMessengerToolContext): ToolSet {
  const messageAgentTool = tool({
    description: MESSAGE_AGENT_DESCRIPTION,
    inputSchema: messageAgentInputSchema,
    async execute(input: MessageAgentInput, execution) {
      const expectReply = input.expectReply ?? true;
      const scope = ctx.sender.deliveryScope?.() ?? null;
      if (scope === null) {
        return {
          ok: false as const,
          delivered: false as const,
          threadId: null,
          refusal: 'delivery_failed' as const,
          note: REFUSAL_NOTES.delivery_failed,
        };
      }
      const outcome = await ctx.messenger.deliver({
        deliveryKey: `${scope}\0${execution.toolCallId}`,
        fromAgentId: ctx.sender.agentId,
        toAgent: input.toAgent,
        body: input.message,
        expectReply,
        provenance: ctx.sender.provenance?.() ?? null,
        ...(input.attachments === undefined || input.attachments.length === 0
          ? {}
          : {
              attachments: input.attachments.map((attachment) =>
                'path' in attachment
                  ? {
                      path: attachment.path,
                      expectedContentHash: ctx.sender.observedContent?.(attachment.path) ?? null,
                    }
                  : attachment
              ),
            }),
      });
      if (!outcome.delivered) {
        return {
          ok: false as const,
          delivered: false as const,
          threadId: outcome.threadId,
          refusal: outcome.refusal,
          note: REFUSAL_NOTES[outcome.refusal],
          // Carried as a separate field rather than spliced into the sentence,
          // so the constant above never goes stale when an agent is renamed.
          ...(outcome.knownAgents === undefined ? {} : { agents: outcome.knownAgents }),
          // The concrete obstacle, when the port knows one. Without it the model
          // can only repeat "could not be started", which is what left a live
          // drive with an unactionable dead end (see `reason` on the port).
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        };
      }
      return {
        ok: true as const,
        delivered: true as const,
        threadId: outcome.threadId,
        note: outcome.replyExpected
          ? DELIVERED_WITH_REPLY(outcome.recipientName)
          : DELIVERED_NO_REPLY(outcome.recipientName),
      };
    },
  });

  return {
    [MESSAGE_AGENT_TOOL_NAME]: attachGatedToolMetadata(messageAgentTool, {
      permissionKey: A2A_MESSAGE_PERMISSION_KEY,
      // See summaries.ts: argued to the middle rather than defaulted to `high`.
      riskProfile: 'medium',
      // NOT a filesystem target, and the line that keeps this tool reachable at
      // all: without it the gate's fs seams read `input.path`, find nothing,
      // resolve to nothing, and refuse every message `out_of_grant` with no
      // card. `capability` rather than `url` — a recipient is neither a website
      // nor a path, and of the three declared kinds `capability` is the one that
      // means "an addressable thing that is not a place", which is what an agent
      // id is. Adding a fourth kind would touch every seam that asks
      // `hasFilesystemTarget`, for a distinction no seam acts on.
      targetKind: 'capability',
      summarize: (toolInput) => summarizeAgentMessage(toolInput),
    }),
    // Registered with the messenger rather than in its own gate slot: a
    // hand-over only exists where messaging does, and one registration keeps
    // the executable set and the classification set one expression.
    ...(ctx.handover === undefined ? {} : buildHandoverReadTools(ctx.handover)),
  };
}

export { MESSAGE_AGENT_TOOL_NAME };
