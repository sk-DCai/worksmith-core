import { utf8ByteLength } from '../runtime/limits.js';

/** Pure shared wire framing; callers choose their platform's SHA-256 implementation. */
export interface EffectKeyTuple {
  readonly jobId: string;
  readonly checkpointKey: string;
  readonly toolIdentity: string;
  readonly normalizedTarget: string;
  readonly inputHash: string;
}

/**
 * The C1 effect kinds: the single typed source (C1.1 review N1). Core
 * (`job-identity.ts`) and the DB schema (`job-effect-intents.ts`) import this
 * list, so a kind cannot exist in one layer and be refused by another.
 */
export const effectKinds = [
  'file-write',
  'code-execution',
  'publication',
  'app-call',
  'message',
] as const;
export type EffectKind = (typeof effectKinds)[number];

const isEffectKind = (value: string): value is EffectKind =>
  (effectKinds as readonly string[]).includes(value);
// biome-ignore lint/suspicious/noControlCharactersInRegex: Durable identities reject C0 controls.
const c0Controls = /[\u0000-\u001f]/u;

/** An exact, known kind prefix binds effect semantics to the key's tool component. */
export function requireEffectToolIdentity(toolIdentity: string, expectedKind?: string): void {
  const separator = toolIdentity.indexOf(':');
  const kind = toolIdentity.slice(0, separator);
  if (
    separator < 1 ||
    separator === toolIdentity.length - 1 ||
    !isEffectKind(kind) ||
    (expectedKind !== undefined && kind !== expectedKind)
  )
    throw new TypeError('Invalid effect tool kind prefix');
}

export function encodeEffectKeyTuple(input: EffectKeyTuple): string {
  const tuple = [
    input.jobId,
    input.checkpointKey,
    input.toolIdentity,
    input.normalizedTarget,
    input.inputHash,
  ];
  for (const [index, value] of tuple.entries()) {
    if (
      typeof value !== 'string' ||
      !value ||
      value.length > (index < 2 ? 512 : 8192) ||
      /[\uD800-\uDFFF]/u.test(value) ||
      c0Controls.test(value)
    )
      throw new TypeError('Invalid effect identity component');
  }
  requireEffectToolIdentity(input.toolIdentity);
  if (!/^[0-9a-f]{64}$/u.test(input.inputHash)) throw new TypeError('Invalid effect input hash');
  return `effect:v1:${tuple.map((value) => `${utf8ByteLength(value)}:${value}`).join('')}`;
}
