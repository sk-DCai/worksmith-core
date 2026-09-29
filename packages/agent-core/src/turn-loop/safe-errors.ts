import { MODEL_USAGE_FRAGMENT_LIMIT, runtimeIdSchema } from '@worksmith/protocol';

import type { RunAgentTurnError, RunAgentTurnErrorKind } from './types.js';

const TURN_ERROR_MESSAGES = {
  validation: 'The request was invalid.',
  history_unavailable: 'Conversation history is unavailable.',
  tool_registry_failed: 'Tools are unavailable.',
  tool_lifecycle_failed: 'A tool could not be completed safely.',
  model_outcome_unknown: 'The model result could not be confirmed.',
  model_stream_failed: 'The model stream did not complete.',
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
