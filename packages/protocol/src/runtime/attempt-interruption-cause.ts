import { z } from 'zod';

/**
 * Why a model attempt was interrupted (INTERRUPT-CAUSE-1). Written beside the
 * attempt's reason sentence as `runtime_step_attempts.usage_json.cause`, so a
 * stuck run can be told apart from the durable record alone: a stall, a dead
 * connection, a provider answer, a cancellation or the app stopping.
 *
 * A closed vocabulary. `code` comes only from fixed whitelists (a network errno
 * or undici code, a spend-refusal or pre-acceptance kind) and `status` is the
 * provider's HTTP status; neither is ever a message, URL or response body.
 */
export const ATTEMPT_INTERRUPTION_CAUSE_KINDS = [
  'stall_no_output',
  'stall_open_tool_input',
  'stall_after_output',
  'transport_error',
  'provider_error',
  'provider_rejected',
  'aborted',
  'cancelled',
  'spend_refused',
  'stream_refused',
  'tool_delivery_lost',
  'tool_lifecycle',
  'dispatch_marker_failed',
  'usage_fragment_limit',
  'runtime_interrupted',
  'run_failed',
  'app_stopped',
  'unknown',
] as const;
export type AttemptInterruptionCauseKind = (typeof ATTEMPT_INTERRUPTION_CAUSE_KINDS)[number];

export const attemptInterruptionCauseSchema = z
  .object({
    kind: z.enum(ATTEMPT_INTERRUPTION_CAUSE_KINDS),
    code: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/u)
      .optional(),
    status: z.number().int().min(400).max(599).optional(),
  })
  .strict();
export type AttemptInterruptionCause = z.infer<typeof attemptInterruptionCauseSchema>;
