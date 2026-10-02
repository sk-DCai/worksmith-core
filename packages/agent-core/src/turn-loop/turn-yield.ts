// Which tool calls END the turn on purpose.
//
// A step that resolves `ask_user` has put a question card in front of the user;
// dispatching another model step past it would bury the card under whatever the
// model says next — or worse, let the model answer its own question — and the
// extra dispatch is also where every post-question degradation lived: follow-up
// prose flipped the OS notification from `question` to `turn-complete` (the
// classifier reads the run's LAST transcript row), and an obediently EMPTY
// follow-up step tripped the empty-response guard and settled the run FAILED
// after the card was already up. The loop therefore treats such a step as a
// deliberate YIELD: the checkpoint is written terminal with finish reason
// `stop` (the honest description — the turn is complete and nothing failed)
// and the run settles `completed`. The user's tap, or whatever they type
// instead, arrives as an ordinary next message and starts the next run the
// ordinary way — there is no suspension and nothing to resume.
//
// TWO SEAMS READ THIS MODULE, through the shared step rule (`next-after-step.ts`,
// RD-2): the runner's adapter (`runner-step-state.ts`) and the loop's
// (`loop-step-decision.ts`) hand the rule the same facts, and the rule decides.
// The yield can arrive two ways:
//  - LIVE ({@link stepYieldsTurnToUser}): the step that just ran resolved a
//    yielding call, visible in its own `toolCalls`/`toolResults`. The rule
//    yields only for a healthy `tool-calls` step (nothing suspended, every call
//    settled, none errored). The runner then SEALS the run's message with
//    `finish(stop)` — the SDK's `finish(tool-calls)` is normalized away on the
//    assumption that another step follows, and the durable stream refuses a
//    terminal envelope while the message lifecycle is open — and the loop
//    commits the same step terminal.
//  - APPROVAL RESUME ({@link resumeYieldsTurnToUser}): a gated `ask_user` (or a
//    gated companion beside a settled one) suspended the step, and the resumed
//    dispatch re-executes the approved call ATTRIBUTED TO PRIOR HISTORY — the
//    resumed step's own `toolCalls` are empty, so the live reading can never
//    see it. Worse, the SDK's resume flow follows that re-execution with a
//    fresh provider generation, recreating every degradation above. The runner
//    (which suppresses that generation) and the loop both read this one
//    predicate off the same message history after the replay, so they cannot
//    disagree.

import { ASK_USER_TOOL_NAME, REQUEST_FROM_AGENT_TOOL_NAME } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
import { isToolError } from './tool-step-outcome.js';
import { hasErroredToolCalls, hasResolvedToolCalls } from './turn-checkpoint.js';
import { stepToolNames } from './turn-helpers.js';
import type { ModelStepResult } from './types.js';

/**
 * The closed set of tools whose RESOLVED call yields the turn: to the user
 * (`ask_user`), or to a colleague whose answer resumes the job (L8-1
 * `request_from_agent`, which yields only when its ask was delivered and now
 * waits; a refused ask leaves the model to carry on).
 */
export const TURN_YIELDING_TOOL_NAMES: ReadonlySet<string> = new Set([
  ASK_USER_TOOL_NAME,
  REQUEST_FROM_AGENT_TOOL_NAME,
]);

/** Whether a `request_from_agent` result says the job now waits for its answer. */
function requestWaits(output: unknown): boolean {
  if (output === null || typeof output !== 'object') return false;
  // A live step's result is the tool's own object; a model message wraps it as `json`.
  const record = output as { readonly waiting?: unknown; readonly type?: unknown; value?: unknown };
  if (record.type === 'json') return requestWaits(record.value);
  return record.waiting === true;
}

function stepResultWaits(step: unknown): boolean {
  if (step === null || typeof step !== 'object') return false;
  const results = (step as { readonly toolResults?: unknown }).toolResults;
  return (
    Array.isArray(results) &&
    results.some(
      (result: unknown) =>
        result !== null &&
        typeof result === 'object' &&
        (result as { readonly toolName?: unknown }).toolName === REQUEST_FROM_AGENT_TOOL_NAME &&
        requestWaits((result as { readonly output?: unknown }).output)
    )
  );
}

/**
 * Whether this step's tool calls include a turn-yielding one.
 *
 * A step may carry OTHER tool calls beside the yielding one — the step runner
 * has already executed and settled every call of the step by the time the loop
 * reads it, so the semantics are "finish all of this step's work, then yield":
 * no settled companion result is discarded, and none is re-dispatched.
 *
 * The caller is responsible for asking only about a HEALTHY step — one whose
 * tool calls all resolved and none errored — because a failed or suspended
 * `ask_user` call produced no card and must keep its ordinary outcome.
 */
export function stepYieldsTurnToUser(step: unknown): boolean {
  return stepToolNames(step).some((name) =>
    name === REQUEST_FROM_AGENT_TOOL_NAME
      ? stepResultWaits(step)
      : TURN_YIELDING_TOOL_NAMES.has(name)
  );
}

/**
 * Whether the step that JUST RAN ends the turn on a yielding call: a healthy
 * `tool-calls` step — nothing suspended for approval, every call resolved,
 * none errored — whose calls include a yielding tool.
 *
 * The shared step rule (`next-after-step.ts`) composes this same reading from
 * the step's facts, and the runner and the loop ask the rule rather than call
 * this (RD-2). The runner needs the reading because of what the yield does to
 * the durable stream:
 * the SDK closes a tool step with `finish-step` and then a `finish(tool-calls)`
 * that the lifecycle normalizer drops — correctly, for a step another step
 * follows, since the run's message is sealed by that next step's chunks or by
 * the run's real `finish`. A yielding step is followed by nothing, so the
 * message would stay open forever and the store would refuse the terminal
 * envelope the loop's checkpoint asks for (`Durable terminal arrived before the
 * AI message lifecycle completed` — the S1 regression of the first landing,
 * which parked every question run `outcome_unknown` with no card). The runner
 * therefore seals the message with a `finish(stop)` exactly when the rule
 * yields, and the loop stamps the checkpoint terminal `stop` from the same
 * decision.
 */
export function liveStepYieldsTurnToUser(
  result: Pick<ModelStepResult, 'finishReason' | 'step' | 'suspension'>
): boolean {
  return (
    result.finishReason === 'tool-calls' &&
    result.suspension === undefined &&
    hasResolvedToolCalls(result.step) &&
    !hasErroredToolCalls(result.step) &&
    stepYieldsTurnToUser(result.step)
  );
}

/** The structural face of one message content part, for the history walk. */
interface HistoryPart {
  readonly type?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly approvalId?: unknown;
  readonly approved?: unknown;
  readonly output?: unknown;
}

function contentParts(message: ModelMessage | undefined): readonly HistoryPart[] {
  const content: unknown = message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is HistoryPart => part !== null && typeof part === 'object');
}

/**
 * Result outputs that count as A CARD ACTUALLY SHOWN. The model-message result
 * vocabulary is the SDK's `createToolModelOutput` set: `text`/`json`/`content`
 * are genuine outputs, `execution-denied` is a refusal and `error-text`/
 * `error-json` are failures — neither put anything in front of the user, and an
 * unknown shape is treated the same way (the safe direction is "no yield",
 * which is exactly the pre-yield status quo).
 */
const GENUINE_RESULT_OUTPUT_TYPES: ReadonlySet<unknown> = new Set(['text', 'json', 'content']);

function settledWithGenuineOutput(result: HistoryPart): boolean {
  const output = result.output;
  if (output === null || typeof output !== 'object') return false;
  // A `json` refusal (`ok: false` + a canonical error, e.g. the input seam's) is a failure too:
  // the same definition the three-strikes accounting uses.
  if (isToolError(result)) return false;
  if (result.toolName === REQUEST_FROM_AGENT_TOOL_NAME) return requestWaits(output);
  return GENUINE_RESULT_OUTPUT_TYPES.has((output as { readonly type?: unknown }).type);
}

/**
 * Whether resuming this history will end the turn on a yielding tool call.
 *
 * True exactly when the SUSPENDED STEP — the last assistant message, with its
 * trailing tool messages of settled results and approval responses — is about
 * to have a turn-yielding call settled with a genuine output: either the call
 * already settled before the suspension (a gated companion suspended beside
 * it), or the yielding call itself is the one the user just APPROVED (the
 * SDK's resume replay executes it before any generation). A DENIED yielding
 * call keeps its ordinary outcome — `execution-denied` settles it, no card
 * exists, and the model gets its normal chance to respond to the refusal.
 *
 * False whenever any approval-requested call of the step is still unanswered:
 * that resume re-suspends to ask the next card (F-62) rather than finishing
 * the step, so nothing may be suppressed or classified terminal yet.
 *
 * Scoped to the LAST assistant message on purpose: loaded history legitimately
 * contains settled `ask_user` calls from PRIOR turns, and reading those as
 * "this resume yields" would silence the model on every later approval in the
 * conversation.
 */
export function resumeYieldsTurnToUser(messages: readonly ModelMessage[]): boolean {
  let stepIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]?.role;
    if (role === 'assistant') {
      stepIndex = index;
      break;
    }
    if (role !== 'tool') return false;
  }
  if (stepIndex < 0 || stepIndex === messages.length - 1) return false;

  const callNames = new Map<string, string>();
  const requestedCallIdByApprovalId = new Map<string, string>();
  for (const part of contentParts(messages[stepIndex])) {
    if (
      part.type === 'tool-call' &&
      typeof part.toolCallId === 'string' &&
      typeof part.toolName === 'string'
    ) {
      callNames.set(part.toolCallId, part.toolName);
    }
    if (
      part.type === 'tool-approval-request' &&
      typeof part.approvalId === 'string' &&
      typeof part.toolCallId === 'string'
    ) {
      requestedCallIdByApprovalId.set(part.approvalId, part.toolCallId);
    }
  }
  if (callNames.size === 0) return false;

  const results = new Map<string, HistoryPart>();
  const answers = new Map<string, boolean>();
  for (let index = stepIndex + 1; index < messages.length; index += 1) {
    for (const part of contentParts(messages[index])) {
      if (part.type === 'tool-result' && typeof part.toolCallId === 'string') {
        results.set(part.toolCallId, part);
      }
      if (
        part.type === 'tool-approval-response' &&
        typeof part.approvalId === 'string' &&
        typeof part.approved === 'boolean'
      ) {
        answers.set(part.approvalId, part.approved);
      }
    }
  }
  // Not a resume at all — no approval was just answered.
  if (answers.size === 0) return false;
  const approvedCallIds = new Set<string>();
  for (const [approvalId, toolCallId] of requestedCallIdByApprovalId) {
    const answer = answers.get(approvalId);
    // An unanswered sibling means this dispatch re-suspends to ask it (F-62).
    if (answer === undefined && !results.has(toolCallId)) return false;
    if (answer === true) approvedCallIds.add(toolCallId);
  }
  for (const [toolCallId, toolName] of callNames) {
    if (!TURN_YIELDING_TOOL_NAMES.has(toolName)) continue;
    const result = results.get(toolCallId);
    if (result !== undefined) {
      if (settledWithGenuineOutput(result)) return true;
      continue;
    }
    // An approved ask may still be refused when it runs, so only its result can say it waits.
    if (approvedCallIds.has(toolCallId) && toolName !== REQUEST_FROM_AGENT_TOOL_NAME) return true;
  }
  return false;
}
