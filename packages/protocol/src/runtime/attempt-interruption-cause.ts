import { z } from 'zod';

/**
 * Why a model attempt was interrupted (INTERRUPT-CAUSE-1). Written beside the
 * attempt's reason sentence as `runtime_step_attempts.usage_json.cause`, so a
 * stuck run can be told apart from the durable record alone: a stall, a dead
 * connection, a provider answer, a cancellation or the app stopping.
 *
 * A closed vocabulary. `code` comes only from fixed whitelists, each tied to
 * its kind (a network errno or undici code, a spend-refusal or pre-acceptance
 * kind) and `status` is the provider's HTTP status; neither is ever a message,
 * URL or response body.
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
  'credit_exhausted',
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

/**
 * The network errnos a transport failure may name (CL-364's set, as
 * agent-core's transport retry reads them). A local errno (EACCES, ENOENT…) is
 * not the network and never lands here.
 */
export const ATTEMPT_INTERRUPTION_NETWORK_ERRNOS = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
] as const;
/** undici's own error codes (`UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_SOCKET`…), bounded. */
const UNDICI_CODE = /^UND_ERR_[A-Z_]{1,40}$/u;

/** Is this a code a `transport_error` cause may carry: a network errno or an undici code? */
export function isAttemptInterruptionNetworkCode(code: string): boolean {
  return (
    (ATTEMPT_INTERRUPTION_NETWORK_ERRNOS as readonly string[]).includes(code) ||
    UNDICI_CODE.test(code)
  );
}

/** The spend ledger's refusals (agent-core's `AttemptSpendRefusal`). */
export const ATTEMPT_SPEND_REFUSAL_CODES = [
  'over_ceiling',
  'suspended',
  'unpriced_model',
  'duplicate_attempt',
] as const;
/** The provider's refusals before it accepted the call (agent-core's `PreAcceptanceRejectionKind`). */
export const ATTEMPT_PRE_ACCEPTANCE_REJECTION_CODES = [
  'invalid_request',
  'credential',
  'rate_limited',
] as const;

/** A cause that carries no code and no status. */
const bare = <Kind extends AttemptInterruptionCauseKind>(kind: Kind) =>
  z.object({ kind: z.literal(kind) }).strict();

/**
 * Each code belongs to the one kind that carries it (CX-1299 F1): an
 * identifier-shaped value no whitelist names is refused, and so is a code or a
 * status on a kind that carries none. Old rows are not re-read through this.
 */
export const attemptInterruptionCauseSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('transport_error'),
      code: z.string().max(48).refine(isAttemptInterruptionNetworkCode),
    })
    .strict(),
  z
    .object({ kind: z.literal('spend_refused'), code: z.enum(ATTEMPT_SPEND_REFUSAL_CODES) })
    .strict(),
  z
    .object({
      kind: z.literal('provider_rejected'),
      code: z.enum(ATTEMPT_PRE_ACCEPTANCE_REJECTION_CODES),
      status: z.number().int().min(400).max(499),
    })
    .strict(),
  z
    .object({ kind: z.literal('provider_error'), status: z.number().int().min(400).max(599) })
    .strict(),
  bare('stall_no_output'),
  bare('stall_open_tool_input'),
  bare('stall_after_output'),
  bare('aborted'),
  bare('cancelled'),
  bare('stream_refused'),
  bare('tool_delivery_lost'),
  bare('tool_lifecycle'),
  bare('dispatch_marker_failed'),
  bare('usage_fragment_limit'),
  bare('runtime_interrupted'),
  bare('run_failed'),
  bare('app_stopped'),
  bare('credit_exhausted'),
  bare('unknown'),
]);
export type AttemptInterruptionCause = z.infer<typeof attemptInterruptionCauseSchema>;
