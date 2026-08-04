import { runtimeIdSchema, runtimeModelIdSchema } from '@worksmith/protocol';

import type { ModelStepResult } from './types.js';

export const SAFE_DURABLE_MODEL_ERROR_TEXT = 'The model or tool operation did not complete.';

const PRIVATE_PATH_PATTERN =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|private|etc|opt|root|workspace)\/)[^\s"'<>]*/gu;
const PREFIXED_SECRET_PATTERN = /\b(?:sk|pk|api|token|secret)[-_][A-Za-z0-9._-]{8,}\b/giu;
const BEARER_SECRET_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/giu;
const STRUCTURAL_STRING_KEYS = new Set(['kind', 'state', 'type']);
const FINISH_REASONS = new Set([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
]);
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const STRUCTURAL_VALUE_PATTERN = /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u;
const MIME_TYPE_PATTERN = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u;
const OMITTED_METADATA_KEYS = new Set([
  'headers',
  'providerMetadata',
  'providerOptions',
  'responseHeaders',
]);

/**
 * Property names whose value is a REPLAY PAYLOAD rather than prose: the tool
 * input a resumed run re-dispatches, and the tool output the model reads back.
 * Editing one character inside them changes what the tool DOES. Observed live:
 * an approved write resumed with `[REDACTED_PATH]` substituted for its `path`
 * argument, failed input validation, and the user's file was never written
 * while the receipt still claimed it — and the placeholder was what the UI
 * showed for the call.
 *
 * The exemption is deliberately NARROW — it covers only the rewrites that
 * corrupted that argument:
 *
 *   - free-text CONTENT rewriting (private paths, prefixed secrets, bearer
 *     tokens) is skipped, so an argument survives byte-for-byte;
 *   - the STRUCTURAL validators (`id`/`toolName`/`modelId`/`role`/`type`/
 *     `state`/…) are skipped, since a tool's own vocabulary is not the
 *     runtime's and a valid argument must not become `[REDACTED_ID]`.
 *
 * Everything that guards a CREDENTIAL still applies inside a replay payload:
 * the credential field-name rule and the URL rule run exactly as they do
 * outside one. A durable payload is not a display projection — it lands in
 * SQLite (attempt ledger + turn checkpoints) and is streamed to the renderer
 * verbatim — so an `apiKey` nested in a tool input must never be stored as the
 * model produced it.
 *
 * Structural safety also still applies: an error-shaped payload
 * (`type: 'error-text'`, `state: 'output-error'`, an `error`/`errorText`
 * field, a raw `Error`) is replaced exactly as it is anywhere else, so a
 * failure's text never becomes durable through a tool result.
 */
const REPLAY_PAYLOAD_KEYS = new Set(['input', 'output']);

/** Field names whose value is a credential wherever it appears. */
const CREDENTIAL_FIELD_PATTERN = /(?:authorization|credential|password|secret|token|apiKey)/iu;

/**
 * Produces the JSON-compatible, boundary-safe result used for both the next
 * checkpoint and the atomic attempt ledger. Plain model output is preserved;
 * actual errors, error fields, private paths, secrets, and opaque provider
 * metadata are not durable. Inside a replay payload ({@link
 * REPLAY_PAYLOAD_KEYS}) the free-text content passes through verbatim so the
 * resumed run re-dispatches the SAME call — but a credential-named field is
 * redacted there too.
 */
export function sanitizeModelStepResult(result: ModelStepResult): ModelStepResult {
  const sanitized = sanitizeDurableModelValue(result) as ModelStepResult;
  return Object.freeze(sanitized);
}

export function sanitizeDurableModelValue(value: unknown): unknown {
  return sanitizeUnknown(value, new WeakSet<object>());
}

function sanitizeUnknown(
  value: unknown,
  ancestors: WeakSet<object>,
  fieldName?: string,
  replayPayload = false
): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return sanitizeStringField(value, fieldName, replayPayload);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString(10);
  if (typeof value !== 'object') return null;
  if (value instanceof Error) {
    return { name: 'Error', message: SAFE_DURABLE_MODEL_ERROR_TEXT };
  }
  if (value instanceof Date) return value.toISOString();
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeUnknown(item, ancestors, fieldName, replayPayload));
    }
    const output: Record<string, unknown> = {};
    const discriminator = readOwnDataProperty(value, 'type');
    const state = readOwnDataProperty(value, 'state');
    const errorPayload =
      discriminator === 'error-text' ||
      discriminator === 'tool-error' ||
      discriminator === 'tool-input-error' ||
      discriminator === 'tool-output-error' ||
      state === 'input-error' ||
      state === 'output-error';
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (OMITTED_METADATA_KEYS.has(key)) continue;
      let child: unknown;
      try {
        child = 'value' in descriptor ? descriptor.value : descriptor.get?.call(value);
      } catch {
        continue;
      }
      if (child === undefined) continue;
      if (key === 'stack' || key === 'cause') continue;
      if (key === 'error' || key === 'errorText') {
        output[key] = SAFE_DURABLE_MODEL_ERROR_TEXT;
        continue;
      }
      if (errorPayload && (key === 'value' || key === 'message')) {
        output[key] = SAFE_DURABLE_MODEL_ERROR_TEXT;
        continue;
      }
      output[key] = sanitizeUnknown(
        child,
        ancestors,
        key,
        replayPayload || REPLAY_PAYLOAD_KEYS.has(key)
      );
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

function readOwnDataProperty(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function sanitizeStringField(value: string, fieldName?: string, replayPayload = false): string {
  // Structural validators speak the RUNTIME's vocabulary; a replayed argument
  // speaks the tool's, so they are skipped inside a replay payload.
  if (!replayPayload) {
    if (fieldName && (fieldName === 'id' || fieldName.endsWith('Id'))) {
      if (fieldName === 'id' && value === '') return value;
      return runtimeIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'toolName') {
      return runtimeIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'modelId') {
      return runtimeModelIdSchema.safeParse(value).success ? value : '[REDACTED_ID]';
    }
    if (fieldName === 'finishReason') return FINISH_REASONS.has(value) ? value : '[REDACTED]';
    if (fieldName === 'role') return ROLES.has(value) ? value : '[REDACTED]';
    if (fieldName === 'mediaType') return MIME_TYPE_PATTERN.test(value) ? value : '[REDACTED]';
    if (fieldName && STRUCTURAL_STRING_KEYS.has(fieldName)) {
      return STRUCTURAL_VALUE_PATTERN.test(value) ? value : '[REDACTED]';
    }
  }
  // Credential rules apply EVERYWHERE, replay payload or not: this value is
  // durable and rendered, and nothing downstream scrubs it.
  if (fieldName && CREDENTIAL_FIELD_PATTERN.test(fieldName)) return '[REDACTED]';
  if (fieldName === 'url') return sanitizeUrl(value, replayPayload);
  if (replayPayload) return value;
  return value
    .replace(PREFIXED_SECRET_PATTERN, '[REDACTED]')
    .replace(BEARER_SECRET_PATTERN, '[REDACTED]')
    .replace(PRIVATE_PATH_PATTERN, '[REDACTED_PATH]');
}

function sanitizeUrl(value: string, replayPayload = false): string {
  if (value.startsWith('worksmith-artifact://') || value.startsWith('data:')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '[REDACTED_URL]';
    // A vetted https URL with no embedded credentials is left exactly as the
    // tool will re-dispatch it; outside a replay payload it still gets the
    // content pass.
    return replayPayload ? value : sanitizeStringField(value);
  } catch {
    return '[REDACTED_URL]';
  }
}
