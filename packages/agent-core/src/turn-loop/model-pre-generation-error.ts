import { ModelDispatchError } from './model-dispatch-error.js';
import { classifyPreAcceptanceRejection } from './pre-acceptance-rejection.js';
import { safeTurnError } from './safe-errors.js';

/** Host-authored failures known to precede generation. Never provider prose. */
export type ModelPreGenerationErrorKind =
  | 'model_dispatch_failed'
  | 'model_connection_unavailable'
  | 'model_source_refused'
  | 'model_request_rejected'
  | 'model_rate_limited';

export class ModelPreGenerationError extends ModelDispatchError {
  constructor(
    readonly kind: ModelPreGenerationErrorKind,
    readonly retryable = false,
    cause?: unknown
  ) {
    super('pre_acceptance', safeTurnError(kind).message, cause);
    this.name = 'ModelPreGenerationError';
  }
}

/** Walk runner wrappers without reading exception text. */
export function modelPreGenerationError(cause: unknown): ModelPreGenerationError | undefined {
  let current = cause;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof ModelPreGenerationError) return current;
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/** ChatGPT's pre-generation terminal surface; other routes keep their policy. */
export function preGenerationTurnErrorKind(
  providerId: string,
  failure: ModelDispatchError,
  modelContentStreamed: boolean,
  cause: unknown
): ModelPreGenerationErrorKind | 'model_stream_failed' {
  if (
    providerId !== 'openai-chatgpt' ||
    modelContentStreamed ||
    failure.certainty !== 'pre_acceptance'
  )
    return 'model_stream_failed';
  const known = modelPreGenerationError(cause);
  if (known) return known.kind;
  const rejection = classifyPreAcceptanceRejection(failure);
  if (rejection?.kind === 'credential') return 'model_connection_unavailable';
  if (rejection?.kind === 'rate_limited') return 'model_rate_limited';
  if (rejection) return 'model_request_rejected';
  return 'model_dispatch_failed';
}
