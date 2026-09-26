/**
 * Recognising a provider refusal that is DECIDED BEFORE GENERATION.
 *
 * The turn loop stamps `certainty: 'unknown'` on the durable dispatch marker
 * before it calls the provider, because at that instant the outcome genuinely is
 * unknown. It never downgrades that stamp, so a deterministic pre-generation
 * refusal — a Bedrock ValidationException on a malformed tool name, an expired
 * bearer token, a rate-limit bounce — used to terminalize the whole run as
 * `outcome_unknown`. That is a dead end in the UI ("the result needs confirmation
 * before this task can continue"), and it is wrong on the facts: an HTTP 4xx
 * answer to a streaming request means the request was rejected whole. Nothing was
 * generated, nothing was billed, and the task is plainly safe to retry.
 *
 * This module is the pure test for that shape. It is deliberately narrow:
 *  - only an AI-SDK-style API call error (a `statusCode` alongside the `url` it
 *    was returned from) qualifies; an arbitrary `Error` never does;
 *  - only 4xx qualifies. A 5xx may have been produced after the provider began
 *    work, so it stays unknown and still asks for reconciliation;
 *  - the caller must additionally confirm no model content was streamed
 *    (see {@link isModelContentChunk}); an error that reaches us AFTER content
 *    is a mid-stream interrupt whatever its status code.
 */

import { CONNECTION_DROP_PART_TYPE } from '@worksmith/protocol';

/** Why the provider refused. A closed vocabulary — never provider prose. */
export type PreAcceptanceRejectionKind = 'invalid_request' | 'credential' | 'rate_limited';

export interface PreAcceptanceRejection {
  readonly kind: PreAcceptanceRejectionKind;
  readonly statusCode: number;
}

/**
 * Durable interruption reasons. Fixed strings: the durable record and the audit
 * trail must never carry a provider message, a URL, or a response body.
 */
export const PRE_ACCEPTANCE_REJECTION_REASON: Readonly<Record<PreAcceptanceRejectionKind, string>> =
  {
    invalid_request: 'model provider rejected the request before generation',
    credential: 'model provider refused the credential before generation',
    rate_limited: 'model provider rate-limited the request before generation',
  };

/** How far down a `cause` chain to look for the provider error. */
const MAX_CAUSE_DEPTH = 8;

/**
 * UI chunk types that are stream scaffolding rather than model output. A run that
 * has only produced these has produced nothing: the provider request can still
 * have failed whole. The connection-drop notice (L1-7c) is the app's own line,
 * written before the re-sent request is even answered.
 */
const NON_CONTENT_CHUNK_TYPES: ReadonlySet<string> = new Set([
  CONNECTION_DROP_PART_TYPE,
  'start',
  'start-step',
  'finish-step',
  'finish',
  'message-metadata',
  'error',
  'abort',
]);

/**
 * True once the provider has streamed something the model actually generated.
 * Structural on the chunk's discriminant so this module stays free of both the
 * protocol's and the AI SDK's chunk unions.
 */
export function isModelContentChunk(chunk: { readonly type: string }): boolean {
  return !NON_CONTENT_CHUNK_TYPES.has(chunk.type);
}

/**
 * Classify a dispatch failure as a definite, no-spend pre-acceptance refusal, or
 * `undefined` when the outcome is genuinely unknown.
 */
export function classifyPreAcceptanceRejection(cause: unknown): PreAcceptanceRejection | undefined {
  const statusCode = apiCallStatusCode(cause);
  if (statusCode === undefined || statusCode < 400 || statusCode > 499) return undefined;
  return { kind: rejectionKind(statusCode), statusCode };
}

function rejectionKind(statusCode: number): PreAcceptanceRejectionKind {
  if (statusCode === 401 || statusCode === 403) return 'credential';
  if (statusCode === 429) return 'rate_limited';
  return 'invalid_request';
}

/**
 * The HTTP status of the innermost AI-SDK API call error in the chain, if any.
 * Matched structurally rather than by `instanceof`: the provider packages are
 * duplicated across the workspace's module graph, so identity checks are unsafe.
 */
function apiCallStatusCode(cause: unknown): number | undefined {
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const candidate = current as {
      readonly statusCode?: unknown;
      readonly url?: unknown;
      readonly cause?: unknown;
    };
    if (typeof candidate.statusCode === 'number' && typeof candidate.url === 'string') {
      return candidate.statusCode;
    }
    current = candidate.cause;
  }
  return undefined;
}
