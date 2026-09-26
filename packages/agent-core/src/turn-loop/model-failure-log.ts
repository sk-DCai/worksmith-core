// What the developer log says about an interrupted model attempt.
//
// Two lines live here. `reportModelInterruption` is the loop's long-standing
// warning for the classified causes (a refused durable chunk, a stall).
// `reportProviderStreamFailure` is R21's: the residual `stream_error` used to be
// silent, so a run that settled `outcome_unknown` because the provider's stream
// failed left no trace of WHY — the September Sol failure (a Bedrock SDK parse
// error) took a day to attribute for exactly that reason. It now leaves one
// bounded, redacted line.

import type { ModelDispatchError } from './model-dispatch-error.js';
import { redactPrivatePathsInline } from './private-path-redaction.js';
import { apiCallStatusCode, providerErrorCode } from './recovery-policy.js';
import { safeLogContext } from './safe-errors.js';
import { transportErrorCode } from './transport-retry.js';
import type { Logger, ProviderDescriptor } from './types.js';

/** The logger message the provider-stream line rides under; a consumer keys on it. */
export const PROVIDER_STREAM_DIAGNOSTIC_MESSAGE = 'model stream failed';

/** The redacted account of a provider stream failure that settled a run unknown. */
export interface ProviderStreamDiagnostic {
  readonly runId: string;
  readonly attemptId: string;
  readonly providerId: string;
  readonly modelId: string;
  /** The error's class name (`AI_APICallError`, `AI_TypeValidationError`, …). */
  readonly errorName: string;
  /** The HTTP status of the innermost API call error, when there was one. */
  readonly statusCode?: number;
  /** The provider's own error type/code when the SDK exposed one. */
  readonly providerCode?: string;
  /** The network errno or undici code, when the request never got an answer. */
  readonly transportCode?: string;
  /** The error's MESSAGE after redaction — never its body, headers or prompt. */
  readonly message: string;
}

/**
 * Protocol ids may run to 128 chars, but a `runtime-run-<32 hex>` run id and
 * the `<runId>:step:N:attempt:M` derived from it are the realistic shapes; 64
 * keeps both whole, and a longer id keeps its head and tail (the distinguishing
 * suffix) rather than starving the message of its budget.
 */
const MAX_ID_CHARS = 64;
const ID_TAIL_CHARS = 23;
const MAX_NAME_CHARS = 48;
const MAX_MESSAGE_CHARS = 200;
/**
 * The whole formatted line, ids and all, never exceeds this. Sized so a
 * realistic prefix (~255 chars) leaves the full 200-char message intact;
 * `utility-diagnostic-stream.ts` admits the line under the same bound.
 */
export const MAX_PROVIDER_STREAM_LINE_CHARS = 512;
const ELLIPSIS = '…';
const REDACTED = '[…]';

// Redaction, in the order that matters: a JSON body can carry everything else,
// so it goes first; bearer fragments and secret-looking key/value pairs next;
// then addresses and URLs; and finally any long opaque token that survived —
// a bare bearer token pasted into a message has no label to match on. Local
// paths go before all of it, on the raw text: the inline path rule ends a path
// at a line break, which the whitespace collapse would erase; an error line is a
// record, so a name with no visible end is hidden up to that break (PRIV-2).
const JSON_BODY = /\{[\s\S]*\}/g;
/** A body the provider or SDK cut off mid-way has no closing brace; it is a body all the same. */
const UNCLOSED_JSON_BODY = /\{[^}]*$/;
const BEARER = /\bbearer\s+[^\s,;"']+/gi;
const SECRET_KV =
  /\b([A-Za-z0-9_-]*(?:authorization|api[-_]?key|token|secret|password|credential|cookie)[A-Za-z0-9_-]*)\s*[:=]\s*[^\s,;"']+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL = /https?:\/\/\S+/gi;
/**
 * Credential shapes known by their prefix, digits or not: an AWS access key id,
 * an OpenAI/Anthropic `sk-` key, a Composio `ak_`/`ask_` key.
 */
const KNOWN_KEY = /\b(?:AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|(?:ak|ask|sk)_[A-Za-z0-9]{16,})\b/g;
/** Three dot-separated base64url segments: a JWT, whatever its alphabet. */
const JWT = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
/** ≥20 chars of token alphabet holding a digit, `+` or `/`: a key, never an error class or label. */
const OPAQUE_TOKEN = /(?=[A-Za-z0-9_\-+/=]*[0-9+/])[A-Za-z0-9_\-+/=]{20,}/g;

/**
 * The first ~200 characters of a provider error MESSAGE with every fragment
 * that could be a credential, an address, a local path or a response body
 * removed.
 */
export function redactProviderErrorMessage(raw: string): string {
  const redacted = redactPrivatePathsInline(raw, 'record')
    .replace(/\s+/g, ' ')
    .replace(JSON_BODY, `{${ELLIPSIS}}`)
    .replace(UNCLOSED_JSON_BODY, `{${ELLIPSIS}`)
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(SECRET_KV, `$1=${REDACTED}`)
    .replace(EMAIL, '[email]')
    .replace(URL, '[url]')
    .replace(KNOWN_KEY, REDACTED)
    .replace(JWT, REDACTED)
    .replace(OPAQUE_TOKEN, REDACTED)
    .trim();
  return bounded(redacted, MAX_MESSAGE_CHARS);
}

function bounded(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}${ELLIPSIS}` : value;
}

/** Only identifier characters, so an id or class name cannot smuggle a line break. */
function identifier(value: string, max: number): string {
  const clean = value.replace(/[^A-Za-z0-9_.:/-]/g, '');
  if (clean.length === 0) return 'unknown';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - ID_TAIL_CHARS - 1)}${ELLIPSIS}${clean.slice(-ID_TAIL_CHARS)}`;
}

/**
 * The provider's error beneath the loop's wrapper. `dispatchError` either returns
 * the runner's `ModelDispatchError` (whose `cause` is what the SDK raised) or
 * wraps a bare throw (whose `cause` is that throw), so the tagged failure's
 * `cause` is the object whose name and message say what happened. A failure
 * raised with no cause at all speaks for itself.
 */
function providerError(failure: ModelDispatchError): {
  readonly name: string;
  readonly message: string;
} {
  const cause =
    typeof failure.cause === 'object' && failure.cause !== null ? failure.cause : failure;
  const candidate = cause as { readonly name?: unknown; readonly message?: unknown };
  return {
    name: typeof candidate.name === 'string' ? candidate.name : 'unknown',
    message: typeof candidate.message === 'string' ? candidate.message : '',
  };
}

export interface ProviderStreamFailureInput {
  readonly runId: string;
  readonly attemptId: string;
  readonly provider: Pick<ProviderDescriptor, 'providerId' | 'modelId'>;
  /** The failure as the loop classified it: certainty, interruption and the provider's cause. */
  readonly failure: ModelDispatchError;
}

export function providerStreamDiagnostic(
  input: ProviderStreamFailureInput
): ProviderStreamDiagnostic {
  const error = providerError(input.failure);
  const statusCode = apiCallStatusCode(input.failure.cause);
  const providerCode = providerErrorCode(input.failure.cause);
  const transportCode = transportErrorCode(input.failure.cause);
  return {
    runId: identifier(input.runId, MAX_ID_CHARS),
    attemptId: identifier(input.attemptId, MAX_ID_CHARS),
    providerId: identifier(input.provider.providerId, MAX_ID_CHARS),
    modelId: identifier(input.provider.modelId, MAX_ID_CHARS),
    errorName: identifier(error.name, MAX_NAME_CHARS),
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(providerCode === undefined
      ? {}
      : { providerCode: identifier(providerCode, MAX_NAME_CHARS) }),
    ...(transportCode === undefined ? {} : { transportCode }),
    message: redactProviderErrorMessage(error.message),
  };
}

/** One line, `key=value` pairs, hard-bounded — the shape the utility's stderr channel carries. */
export function formatProviderStreamDiagnostic(diagnostic: ProviderStreamDiagnostic): string {
  const line =
    `[model-stream] run=${diagnostic.runId} attempt=${diagnostic.attemptId}` +
    ` provider=${diagnostic.providerId} model=${diagnostic.modelId}` +
    ` error=${diagnostic.errorName} status=${diagnostic.statusCode ?? 'none'}` +
    ` code=${diagnostic.providerCode ?? 'none'} transport=${diagnostic.transportCode ?? 'none'}` +
    ` message="${diagnostic.message}"`;
  return bounded(line, MAX_PROVIDER_STREAM_LINE_CHARS);
}

/** Structural, for a logger on the far side of a package boundary. */
export function isProviderStreamDiagnostic(context: unknown): context is ProviderStreamDiagnostic {
  if (typeof context !== 'object' || context === null) return false;
  const candidate = context as Record<string, unknown>;
  return (
    typeof candidate.runId === 'string' &&
    typeof candidate.attemptId === 'string' &&
    typeof candidate.providerId === 'string' &&
    typeof candidate.modelId === 'string' &&
    typeof candidate.errorName === 'string' &&
    typeof candidate.message === 'string' &&
    (candidate.statusCode === undefined || typeof candidate.statusCode === 'number') &&
    (candidate.providerCode === undefined || typeof candidate.providerCode === 'string') &&
    (candidate.transportCode === undefined ||
      (typeof candidate.transportCode === 'string' &&
        /^[A-Z][A-Z0-9_]{1,47}$/u.test(candidate.transportCode)))
  );
}

/**
 * The R21 line. Called at the ONE place the loop settles an attempt
 * `outcome_unknown`, so it fires once per settled attempt — never per retry
 * or per chunk — and only for the residual: a refused durable chunk and a
 * stall have their own warning below, a 4xx never reaches here at all (the
 * loop downgrades it to a typed pre-acceptance refusal, which is retryable).
 */
export function reportProviderStreamFailure(
  logger: Logger,
  input: ProviderStreamFailureInput
): void {
  if (input.failure.interruption !== 'stream_error') return;
  logger.warn(PROVIDER_STREAM_DIAGNOSTIC_MESSAGE, { ...providerStreamDiagnostic(input) });
}

/**
 * The classified-cause warning, for the developer watching a run live. It says
 * exactly what the durable reason says: the residual is silent here (it would
 * speak over a refusal the precedence describes better — and it has its own
 * line above), and so is a cancellation, which a stall can race — the attempt
 * is recorded as cancelled, so the log must not call it a stall.
 */
export function reportModelInterruption(
  logger: Logger,
  input: {
    readonly runId: string;
    readonly attemptId: string;
    readonly failure: ModelDispatchError;
    readonly duringCallCancellation: boolean;
  }
): void {
  const interruption = input.failure.interruption;
  // `undefined` is the type's, not the loop's: the loop tags every failure it
  // catches through `withInterruption` before it reaches here.
  if (
    interruption === undefined ||
    interruption === 'stream_error' ||
    input.duringCallCancellation
  ) {
    return;
  }
  logger.warn('model attempt interrupted', {
    runId: input.runId,
    attemptId: input.attemptId,
    certainty: input.failure.certainty,
    ...safeLogContext(`model_interrupted_${interruption}`),
  });
}
