import { runtimeIdSchema } from '@worksmith/protocol';

import type { RunAgentTurnError, RunAgentTurnErrorKind } from './types.js';

const TURN_ERROR_MESSAGES = {
  validation: 'The request was invalid.',
  history_unavailable: 'Conversation history is unavailable.',
  tool_registry_failed: 'Tools are unavailable.',
  tool_lifecycle_failed: 'A tool could not be completed safely.',
  model_outcome_unknown: 'The model result could not be confirmed.',
  model_stream_failed: 'The model stream did not complete.',
  content_filtered: 'The model’s safety filter blocked the reply.',
  output_limit_exceeded: 'The model output limit was reached.',
  step_limit_exceeded: 'The model step limit was reached.',
  projection_failed: 'The result could not be saved.',
  memory_failed: 'Memory could not be updated.',
  empty_responses_exceeded: 'The model returned empty replies and the turn was stopped.',
  repetition_detected: 'The model repeated itself and the turn was stopped.',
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
