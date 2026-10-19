import { MODEL_USAGE_FRAGMENT_LIMIT, runtimeIdSchema } from '@worksmith/protocol';

import type { Logger, RunAgentTurnError, RunAgentTurnErrorKind } from './types.js';

const TURN_ERROR_MESSAGES = {
  validation: 'The request was invalid.',
  history_unavailable: 'Conversation history is unavailable.',
  tool_registry_failed: 'Tools are unavailable.',
  tool_lifecycle_failed: 'A tool could not be completed safely.',
  model_outcome_unknown: 'The model result could not be confirmed.',
  waiting_for_credit: 'This task is waiting for Worksmith credit.',
  model_stream_failed: 'The model stream did not complete.',
  model_dispatch_failed:
    'Worksmith could not prepare the selected model. No model request was sent.',
  model_connection_unavailable: 'The selected model connection could not authorize this request.',
  model_source_refused: 'The selected model connection cannot be used for this work.',
  model_request_rejected: 'The model service rejected this request before generating a reply.',
  model_rate_limited: 'The model connection has reached its usage limit. Try again later.',
  model_unreachable: "Couldn't reach the model.",
  model_usage_fragment_limit: `Model usage supports at most ${MODEL_USAGE_FRAGMENT_LIMIT} total fragments, including tools.`,
  tool_calls_unresolved: 'A tool call did not return a settled result.',
  tool_failures_exceeded: 'Tools failed three consecutive steps and the turn was stopped.',
  content_filtered: 'The model’s safety filter blocked the reply.',
  output_limit_exceeded: 'The model output limit was reached.',
  step_limit_exceeded: 'The model step limit was reached.',
  projection_failed: 'The result could not be saved.',
  memory_failed: 'Memory could not be updated.',
  empty_responses_exceeded: 'The model returned empty replies and the turn was stopped.',
  repetition_detected: 'The model repeated itself and the turn was stopped.',
  no_progress_judged: 'The run stopped making progress and the turn was stopped.',
  // W0b checkpoint (b). A refusal is a DECISION, not a fault, so each of these
  // says what stopped the run and what moves it — the same voice the admission
  // refusal already speaks on screen (`workspace-spend-copy.ts`), written here
  // because this is where the turn vocabulary lives and agent-core cannot see
  // the renderer. The public envelope stays codes-only; these are the durable,
  // trusted-side sentences.
  spend_ceiling_reached:
    'Spending window reached — this run stopped, and starts again when the window rolls or you raise the ceiling.',
  workspace_suspended:
    'Work is stopped for this workspace — this run stopped, and starts again when you resume it.',
  model_unpriced:
    'This model has no price set, so its spend cannot be counted — set a maximum per request for its source, or pick a priced model.',
  tools_changed_mid_step:
    "This task stopped because the agent's tools changed partway through a step. Start it again to carry on.",
  step_preparation_failed: "Worksmith couldn't prepare the next step. You can continue the task.",
} as const satisfies Record<RunAgentTurnErrorKind, string>;

/** Public and durable turn errors never reflect provider or adapter details. */
export function safeTurnError<K extends RunAgentTurnErrorKind>(
  kind: K,
  correlationId?: string
): RunAgentTurnError & { readonly kind: K } {
  const safeCorrelationId = validatedCorrelationId(correlationId);
  return {
    kind,
    message: TURN_ERROR_MESSAGES[kind],
    ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
  };
}

/**
 * Every place a turn refuses as `validation`. The public error is the same one
 * sentence for all of them, so the diagnostic log names WHICH check refused —
 * a closed id and nothing else: no free text, no ids, no payload.
 */
export type TurnValidationSite =
  | 'turn_input_invalid'
  | 'turn_option_invalid'
  | 'run_id_mismatch'
  | 'input_message_mismatch'
  | 'approval_resolution_mismatch'
  | 'approval_response_invalid'
  | 'model_hint_missing'
  | 'model_capabilities_missing'
  | 'provider_descriptor_invalid';

/** The `validation` refusal, logged with the site that raised it. */
export function invalidTurn(
  logger: Pick<Logger, 'warn'>,
  site: TurnValidationSite
): RunAgentTurnError & { readonly kind: 'validation' } {
  logger.warn('turn refused as invalid', { site });
  return safeTurnError('validation');
}

/** Logger context uses a fixed code instead of an exception message or cause. */
export function safeLogContext(
  errorCode: string,
  correlationId?: string
): Readonly<{ errorCode: string; correlationId?: string }> {
  const safeCorrelationId = validatedCorrelationId(correlationId);
  return {
    errorCode,
    ...(safeCorrelationId ? { correlationId: safeCorrelationId } : {}),
  };
}

function validatedCorrelationId(value: string | undefined): string | undefined {
  return value !== undefined && runtimeIdSchema.safeParse(value).success ? value : undefined;
}
