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
 * Produces the JSON-compatible, boundary-safe result used for both the next
 * checkpoint and the atomic attempt ledger. Plain model output is preserved;
 * actual errors, error fields, private paths, secrets, and opaque provider
 * metadata are not durable.
 */
export function sanitizeModelStepResult(result: ModelStepResult): ModelStepResult {
  const sanitized = sanitizeDurableModelValue(result) as ModelStepResult;
  return Object.freeze(sanitized);
}

export function sanitizeDurableModelValue(value: unknown): unknown {
  return sanitizeUnknown(value, new WeakSet<object>());
}

function sanitizeUnknown(value: unknown, ancestors: WeakSet<object>, fieldName?: string): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeStringField(value, fieldName);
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
      return value.map((item) => sanitizeUnknown(item, ancestors, fieldName));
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
      output[key] = sanitizeUnknown(child, ancestors, key);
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

function sanitizeStringField(value: string, fieldName?: string): string {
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
  if (fieldName && /(?:authorization|credential|password|secret|token|apiKey)/iu.test(fieldName)) {
    return '[REDACTED]';
  }
  if (fieldName === 'url') return sanitizeUrl(value);
  return value
    .replace(PREFIXED_SECRET_PATTERN, '[REDACTED]')
    .replace(BEARER_SECRET_PATTERN, '[REDACTED]')
    .replace(PRIVATE_PATH_PATTERN, '[REDACTED_PATH]');
}

function sanitizeUrl(value: string): string {
  if (value.startsWith('worksmith-artifact://') || value.startsWith('data:')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '[REDACTED_URL]';
    return sanitizeStringField(value);
  } catch {
    return '[REDACTED_URL]';
  }
}
