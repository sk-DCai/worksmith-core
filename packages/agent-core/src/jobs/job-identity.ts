import { configure } from 'safe-stable-stringify';
import { z } from 'zod';

// biome-ignore lint/suspicious/noControlCharactersInRegex: Deliberately reject C0 controls in durable identity fields.
const c0Controls = /[\u0000-\u001f]/u;

const identity = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/[\uD800-\uDFFF]/u.test(value) && !c0Controls.test(value));
export const jobIdSchema = identity.brand<'JobId'>();
export const jobAttemptIdSchema = identity.brand<'JobAttemptId'>();
export const checkpointKeySchema = identity.brand<'CheckpointKey'>();
export const operationIntentIdSchema = identity.brand<'OperationIntentId'>();
export type JobId = z.infer<typeof jobIdSchema>;
export type JobAttemptId = z.infer<typeof jobAttemptIdSchema>;
export type CheckpointKey = z.infer<typeof checkpointKeySchema>;
export type OperationIntentId = z.infer<typeof operationIntentIdSchema>;

export const effectKinds = [
  'file-write',
  'code-execution',
  'publication',
  'app-call',
  'message',
] as const;
export type EffectKind = (typeof effectKinds)[number];
export const intentStates = ['allocated', 'executing', 'succeeded', 'failed', 'uncertain'] as const;
export type IntentState = (typeof intentStates)[number];

export interface JobEffectIdentity {
  readonly jobId: JobId;
  readonly checkpointKey: CheckpointKey;
  /** Includes effect kind and authority/account namespace. */
  readonly toolIdentity: string;
  readonly normalizedTarget: string;
  readonly inputHash: string;
}

const encoder = new TextEncoder();
export const MAX_EFFECT_JSON_BYTES = 262_144;

const stringifyEffectJson = configure({ deterministic: compareUtf8, strict: true });

/** Canonical JSON uses UTF-8 byte ordering, independent of the host locale. */
export function canonicalEffectJson(value: unknown): string {
  validateEffectJson(value, new Set<object>(), { bytes: 0 }, 0);
  const result = stringifyEffectJson(value);
  if (result === undefined || encoder.encode(result).length > MAX_EFFECT_JSON_BYTES)
    throw new TypeError('Effect JSON exceeds its bound');
  return result;
}

/** Validate the domain; the library owns actual JSON encoding and key ordering. */
function validateEffectJson(
  value: unknown,
  seen: Set<object>,
  budget: { bytes: number },
  depth: number
): void {
  if (depth > 64) throw new TypeError('Effect JSON exceeds its depth bound');
  budget.bytes += typeof value === 'string' ? encoder.encode(value).length + 2 : 1;
  if (budget.bytes > MAX_EFFECT_JSON_BYTES) throw new TypeError('Effect JSON exceeds its bound');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (/[\uD800-\uDFFF]/u.test(value))
      throw new TypeError('Effect strings must be well-formed Unicode');
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || value === null || seen.has(value))
    throw new TypeError('Invalid effect JSON');
  const prototype = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    throw new TypeError('Effect input must be plain JSON');
  if (Object.getOwnPropertySymbols(value).length !== 0)
    throw new TypeError('Effect input must be plain JSON');
  if (array && value.length > MAX_EFFECT_JSON_BYTES)
    throw new TypeError('Effect JSON exceeds its bound');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (array && Object.keys(descriptors).length !== value.length + 1)
    throw new TypeError('Sparse or extended effect array');
  seen.add(value);
  try {
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      if (array && (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= value.length))
        throw new TypeError('Extended effect array');
      if (!('value' in descriptor) || !descriptor.enumerable)
        throw new TypeError('Effect input must contain plain data properties');
      if (!array) validateEffectJson(key, seen, budget, depth + 1);
      validateEffectJson(descriptor.value, seen, budget, depth + 1);
    }
  } finally {
    seen.delete(value);
  }
}

function compareUtf8(left: string, right: string): number {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export async function hashEffectJson(
  value: unknown
): Promise<{ readonly json: string; readonly hash: string }> {
  const json = canonicalEffectJson(value);
  return { json, hash: await sha256Text(json) };
}

export async function effectKey(input: JobEffectIdentity): Promise<string> {
  jobIdSchema.parse(input.jobId);
  checkpointKeySchema.parse(input.checkpointKey);
  if (!/^[0-9a-f]{64}$/u.test(input.inputHash)) throw new TypeError('Invalid effect input hash');
  const tuple = [
    input.jobId,
    input.checkpointKey,
    input.toolIdentity,
    input.normalizedTarget,
    input.inputHash,
  ];
  for (const value of tuple) {
    if (!value || value.length > 8192 || /[\uD800-\uDFFF]/u.test(value) || c0Controls.test(value))
      throw new TypeError('Invalid effect identity component');
  }
  const encoded = tuple.map((value) => `${encoder.encode(value).length}:${value}`).join('');
  return `effect:v1:${await sha256Text(`effect:v1:${encoded}`)}`;
}

async function sha256Text(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
