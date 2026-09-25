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

import type { JSONValue, ModelMessage } from 'ai';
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
 * What the model is told about a call that settled before the crash when the
 * store did not keep a readable result (L1-6 D6 F1). The call is still rebuilt:
 * leaving it out would let the resumed step repeat the write under a new id.
 */
export const SETTLED_RESULT_NOT_KEPT =
  "This call finished before the interruption, but its result wasn't kept. Don't repeat it.";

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
  /**
   * What that durable outcome WAS, when the store kept it (L1-6, card v1.3). A
   * call that finished before the crash is rebuilt into the resumed context
   * with this, so the model sees it happened and is never led to repeat it.
   */
  readonly recorded?: RecordedToolOutcome;
}

/** The recorded result of a call that settled before the crash. */
export type RecordedToolOutcome =
  | { readonly kind: 'output'; readonly value: unknown }
  | { readonly kind: 'error'; readonly message: string };

export interface CrashRepairResult {
  readonly repairs: readonly ToolCallRepair[];
  /**
   * The messages to append so the resumed context is provider-valid and honest:
   * ONE assistant message carrying every interrupted call, in order, then ONE
   * tool message: each unresolved call's repair guidance as an error result, and
   * each call that settled before the crash with its RECORDED result, so the
   * resumed step sees it happened and runs nothing twice (L1-6, card v1.3).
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
 * raises no repair, but it is still rebuilt into the messages — with its kept
 * result, or {@link SETTLED_RESULT_NOT_KEPT} — so the resumed step sees it
 * happened. An empty input returns no repairs and no messages, which is what
 * makes running this on every resume (including a clean one) a no-op.
 */
export function repairInterruptedToolCalls(
  calls: readonly InterruptedToolCall[]
): CrashRepairResult {
  // Unresolved calls get guidance; settled calls are rebuilt from their kept
  // result, or with a fixed "finished, don't repeat it" when none was kept.
  const rebuilt = dedupeByCallId(calls);
  if (rebuilt.length === 0) return { repairs: [], messages: [] };
  const repairs = rebuilt.filter((call) => !call.outcomeRecorded).map(repairFor);
  const guidance = new Map(repairs.map((repair) => [repair.toolCallId, repair.guidance]));
  return {
    repairs,
    messages: [
      {
        role: 'assistant',
        content: rebuilt.map((call) => ({
          type: 'tool-call' as const,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input ?? {},
        })),
      },
      {
        role: 'tool',
        content: rebuilt.map((call) => ({
          type: 'tool-result' as const,
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: resultOutput(call, guidance.get(call.toolCallId)),
        })),
      },
    ],
  };
}

/** The same output shape a committed step records: text for a string, else JSON. */
function resultOutput(call: InterruptedToolCall, guidance: string | undefined) {
  const { recorded } = call;
  if (recorded === undefined) {
    return call.outcomeRecorded
      ? { type: 'text' as const, value: SETTLED_RESULT_NOT_KEPT }
      : { type: 'error-text' as const, value: guidance ?? '' };
  }
  if (recorded.kind === 'error') return { type: 'error-text' as const, value: recorded.message };
  return typeof recorded.value === 'string'
    ? { type: 'text' as const, value: recorded.value }
    : { type: 'json' as const, value: toJsonValue(recorded.value) };
}

/** A recorded result is stored JSON, so it is already JSON-safe; null stands in for undefined. */
function toJsonValue(value: unknown): JSONValue {
  const json: JSONValue = JSON.parse(JSON.stringify(value ?? null));
  return json;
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
            ...((seen.recorded ?? call.recorded)
              ? { recorded: seen.recorded ?? call.recorded }
              : {}),
          }
    );
  }
  return [...merged.values()];
}
