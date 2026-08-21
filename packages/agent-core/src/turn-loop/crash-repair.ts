/**
 * Crash repair for a run resumed after its process died mid-tool-call
 * (implementation plan §3.2-7, W1b).
 *
 * PORTED from deepseek-harness@47f9438 `packages/core/session/src/repair.ts`
 * (134 lines): the two recovery codes at :13/:16, the `started` discriminator
 * at :92, and the two model-facing guidance strings at :103-105, carried across
 * intact. What is ours is the SHAPE OF THE EVIDENCE — the donor scans its own
 * session-event log, we are handed one record per interrupted call, because our
 * durable log is three tables rather than one stream (see
 * `packages/agent-runtime/src/crash-repair-resume.ts`, which reads them).
 *
 * THE WHOLE POINT IS THE DISCRIMINATOR. A crash between "the model asked for a
 * tool" and "the tool's outcome was recorded" leaves two completely different
 * situations that look identical from the transcript:
 *
 *  - `TOOL_NOT_STARTED` — nothing durable says the call was ever dispatched, so
 *    nothing happened, so it may simply be replayed. Certainty
 *    `pre_acceptance`, in exactly the sense `model-dispatch-error.ts` already
 *    uses it: a statement about the REQUEST, not about the answer.
 *  - `TOOL_OUTCOME_UNKNOWN` — a durable call-start record exists and no outcome
 *    does. The tool may have run, may have half-run, may have charged a card.
 *    Certainty `unknown`, and `isSafeToRetry` does not admit `unknown`, so this
 *    is NEVER retryable — {@link isCrashRepairRetryable} refuses it structurally
 *    rather than relying on a caller to remember. The recovery vocabulary is
 *    W0b's and is not widened here: no new certainty value is invented for tool
 *    calls, because a tool call whose outcome nobody observed is the same
 *    "unknown" the model dispatch axis already names.
 *
 * AND THE IMPROVEMENT DSH NEVER MADE. The donor tells the MODEL and stops
 * there. A person whose file write may or may not have landed is told nothing
 * at all. {@link outcomeUnknownRepairs} names the calls that owe someone an
 * answer; the composition raises them on the run's error surface through
 * `AgentRuntimeHooks.onToolCallsRepaired`, and the Log's `tool` entry
 * (`packages/db/src/agent-activity.ts`) renders the same uncertainty
 * persistently, named, straight off the ledger.
 */

import type { ModelMessage } from 'ai';
import { canonicalHash } from './canonical-hash.js';
import type {
  CrashRepairCode,
  ModelDispatchCertainty,
  ToolCallRepair,
  TurnCheckpoint,
} from './types.js';

export type { CrashRepairCode, ToolCallRepair } from './types.js';

/** Recovery code for an assistant tool request that never reached a recorded call start. */
export const TOOL_NOT_STARTED = 'TOOL_NOT_STARTED' satisfies CrashRepairCode;

/** Recovery code for a recorded tool call whose completed outcome was not durably recorded. */
export const TOOL_OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN' satisfies CrashRepairCode;

/**
 * What the model is told about a call that WAS dispatched. Ported verbatim from
 * the donor (`repair.ts:103-104`) — the sentence is the contract, and rewording
 * "retry only if idempotent; verify or ask" is how a port quietly loses the
 * thing it was made for.
 */
export const TOOL_OUTCOME_UNKNOWN_GUIDANCE =
  'The tool call was interrupted after it was recorded, but no result was durably recorded. ' +
  'Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the ' +
  'operation is read-only or idempotent; if it may have side effects, first verify external ' +
  'state or ask the user. Do not retry blindly.';

/**
 * What the model is told about a call that never started (donor `repair.ts:105`,
 * with the product name substituted for the donor's).
 */
export const TOOL_NOT_STARTED_GUIDANCE =
  'The tool call was interrupted before Worksmith recorded it as started. ' +
  'Retry it if it is still needed.';

/**
 * One interrupted tool call as the durable log describes it.
 *
 * `callStarted` is the discriminator and nothing else is: it means a durable
 * call-start record exists (our effect ledger reserved the effect), which is the
 * donor's `tool/call` event under another name. It is deliberately a boolean
 * rather than a status, so the caller — which owns the mapping from OUR statuses
 * onto it — cannot leak a storage detail into the classifier.
 */
export interface InterruptedToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  /** The arguments the model sent, replayed into the repaired assistant message. */
  readonly input: unknown;
  /** A durable call-start record exists for this call. */
  readonly callStarted: boolean;
  /** A durable outcome — a result or a recorded failure — exists for this call. */
  readonly outcomeRecorded: boolean;
}

export interface CrashRepairResult {
  readonly repairs: readonly ToolCallRepair[];
  /**
   * The messages to append so the resumed context is provider-valid and honest:
   * ONE assistant message carrying every unresolved tool call, then ONE tool
   * message carrying each call's repair guidance as an error result.
   *
   * Both, and in that order, because our durable checkpoint is written only
   * after a whole step commits — so unlike the donor's log it holds no dangling
   * assistant call to attach a lone result to, and a bare `tool` message with no
   * request above it is rejected by every provider we ship.
   */
  readonly messages: readonly ModelMessage[];
}

/** The certainty a repair code composes with on W0b's axis. Never widened. */
export function crashRepairCertainty(code: CrashRepairCode): ModelDispatchCertainty {
  return code === TOOL_OUTCOME_UNKNOWN ? 'unknown' : 'pre_acceptance';
}

/**
 * Whether a repaired call may be replayed automatically.
 *
 * Structurally false for an unknown outcome. This is the same refusal
 * `recovery-policy.ts` makes at the model boundary — an outcome nobody observed
 * is never redispatched on the runtime's own initiative — expressed once here so
 * no caller has to remember it.
 */
export function isCrashRepairRetryable(repair: ToolCallRepair): boolean {
  return repair.code === TOOL_NOT_STARTED;
}

/** The repairs a person has to be told about, in transcript order. */
export function outcomeUnknownRepairs(
  repairs: readonly ToolCallRepair[]
): readonly ToolCallRepair[] {
  return repairs.filter((repair) => repair.code === TOOL_OUTCOME_UNKNOWN);
}

/**
 * Classify every interrupted call and return the messages that close them.
 *
 * Pure and total: a call whose outcome IS recorded is not a crash casualty and
 * is dropped here — the donor deletes it from `pendingCalls` on `tool/result`
 * (`repair.ts:69`) for the same reason. An empty or fully settled input returns
 * no repairs and no messages, which is what makes running this on every resume
 * (including a clean one) a no-op rather than a hazard.
 */
export function repairInterruptedToolCalls(
  calls: readonly InterruptedToolCall[]
): CrashRepairResult {
  const unresolved = dedupeByCallId(calls).filter((call) => !call.outcomeRecorded);
  if (unresolved.length === 0) return { repairs: [], messages: [] };
  const repairs = unresolved.map(repairFor);
  return {
    repairs,
    messages: [
      {
        role: 'assistant',
        content: unresolved.map((call) => ({
          type: 'tool-call' as const,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input ?? {},
        })),
      },
      {
        role: 'tool',
        content: repairs.map((repair) => ({
          type: 'tool-result' as const,
          toolCallId: repair.toolCallId,
          toolName: repair.toolName,
          output: { type: 'error-text' as const, value: repair.guidance },
        })),
      },
    ],
  };
}

/**
 * The checkpoint a repaired resume dispatches from: the same step, one revision
 * on, with the repair messages appended and `inputHash` recomputed over them.
 *
 * The hash is recomputed rather than carried because it is what the durable
 * attempt row is checked against — leaving the old one would make the record
 * claim the model was sent a context it was not. The hashed field list mirrors
 * `turn-checkpoint.ts`'s private `checkpointInputHash`, and
 * `crash-repair-checkpoint.test.ts` pins the two against each other so a change
 * there fails here instead of silently forking the identity.
 */
export async function applyCrashRepairToCheckpoint(
  checkpoint: TurnCheckpoint,
  repair: CrashRepairResult
): Promise<TurnCheckpoint> {
  if (repair.messages.length === 0) return checkpoint;
  const messages = [...checkpoint.messages, ...repair.messages];
  return {
    ...checkpoint,
    revision: checkpoint.revision + 1,
    messages,
    inputHash: await canonicalHash({
      provider: checkpoint.provider,
      instructions: checkpoint.instructions,
      runtimeContext: checkpoint.runtimeContext,
      toolDefinitionHash: checkpoint.toolDefinitionHash,
      maxOutputTokens: checkpoint.maxOutputTokens,
      maxSteps: checkpoint.maxSteps,
      messages,
      activeTools: checkpoint.activeTools,
    }),
  };
}

function repairFor(call: InterruptedToolCall): ToolCallRepair {
  const code = call.callStarted ? TOOL_OUTCOME_UNKNOWN : TOOL_NOT_STARTED;
  return {
    code,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    certainty: crashRepairCertainty(code),
    retryable: code === TOOL_NOT_STARTED,
    guidance:
      code === TOOL_OUTCOME_UNKNOWN ? TOOL_OUTCOME_UNKNOWN_GUIDANCE : TOOL_NOT_STARTED_GUIDANCE,
  };
}

/**
 * One repair per call id, keeping the FIRST record and preferring any evidence
 * that the call started or settled.
 *
 * The classifier is a public function over a caller-built list, and one call id
 * described twice would emit two `tool-result` parts for the same
 * `toolCallId` — a malformed message rather than a redundant one. Both flags
 * merge by OR, which is the safe reading of each: any evidence the call started
 * makes it the CAUTIOUS classification (unknown outcome, do not retry blindly),
 * and any evidence of an outcome means we have an answer and there is nothing to
 * repair at all.
 */
function dedupeByCallId(calls: readonly InterruptedToolCall[]): readonly InterruptedToolCall[] {
  const merged = new Map<string, InterruptedToolCall>();
  for (const call of calls) {
    const seen = merged.get(call.toolCallId);
    merged.set(
      call.toolCallId,
      seen === undefined
        ? call
        : {
            ...seen,
            callStarted: seen.callStarted || call.callStarted,
            outcomeRecorded: seen.outcomeRecorded || call.outcomeRecorded,
          }
    );
  }
  return [...merged.values()];
}
