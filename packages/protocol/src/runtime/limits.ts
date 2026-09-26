import { z } from 'zod';

/**
 * W1 boundary limits. These values are locked in docs/contracts/w1-runtime.md.
 * Keep the protocol runtime-pure: byte measurement is implemented without Node
 * or browser globals.
 */
export const RUNTIME_LIMITS = {
  idCharacters: 128,
  providerIdCharacters: 64,
  modelIdCharacters: 256,
  textBytes: 64 * 1024,
  errorTextBytes: 4 * 1024,
  providerOptionsBytes: 16 * 1024,
  payloadBytes: 256 * 1024,
  requestBytes: 96 * 1024,
  responseBytes: 512 * 1024,
  chunkBytes: 320 * 1024,
  envelopeBytes: 384 * 1024,
  replayBatchBytes: 512 * 1024,
  replayBatchEnvelopes: 256,
  unacknowledgedBytes: 4 * 1024 * 1024,
  unacknowledgedEnvelopes: 1_024,
  queuedSubscriberBytes: 2 * 1024 * 1024,
  jsonArrayItems: 256,
  jsonObjectKeys: 256,
  jsonKeyCharacters: 128,
  jsonDepth: 16,
  jsonNodes: 4_096,
} as const;

/** Raw transport limits are checked before JSON parse or structured-clone traversal. */
export const TRANSPORT_BYTE_CAPS = {
  request: RUNTIME_LIMITS.requestBytes,
  response: RUNTIME_LIMITS.responseBytes,
  chunk: RUNTIME_LIMITS.chunkBytes,
  envelope: RUNTIME_LIMITS.envelopeBytes,
  batch: RUNTIME_LIMITS.replayBatchBytes,
} as const;
export type TransportBoundary = keyof typeof TRANSPORT_BYTE_CAPS;

export const transportByteLengthSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export function isTransportByteLengthAllowed(
  boundary: TransportBoundary,
  byteLength: unknown
): boolean {
  const parsed = transportByteLengthSchema.safeParse(byteLength);
  return parsed.success && parsed.data <= TRANSPORT_BYTE_CAPS[boundary];
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

export function serializedByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.POSITIVE_INFINITY : utf8ByteLength(serialized);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Wraps `schema` in a serialized-byte ceiling while preserving its inferred
 * types. The return annotation is load-bearing: without it TypeScript infers
 * `ZodEffects<T, any, any>`, because `.refine()` resolves `Output`/`Input`
 * against the `z.ZodTypeAny` constraint (`ZodType<any, ZodTypeDef, any>`)
 * rather than against `T`. Every schema built through this helper — the UI
 * message chunk mirror included — would then infer as `any`, and any assertion
 * made against it would pass vacuously.
 */
export function withSerializedByteCap<T extends z.ZodTypeAny>(
  schema: T,
  maximumBytes: number,
  label: string
): z.ZodEffects<T, z.output<T>, z.input<T>> {
  return schema.refine((value) => serializedByteLength(value) <= maximumBytes, {
    message: `${label} exceeds the ${maximumBytes}-byte limit`,
  });
}

/**
 * Whether one character is a control character protocol text may not carry:
 * C0 except tab, line feed and carriage return, plus DEL.
 */
export function isDisallowedTextControlCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  return (
    (codePoint <= 0x1f && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
    codePoint === 0x7f
  );
}

function hasDisallowedTextControlCharacter(value: string): boolean {
  for (const character of value) {
    if (isDisallowedTextControlCharacter(character)) return true;
  }
  return false;
}

/** Whether `key` may name a member of a protocol JSON object ({@link jsonValueSchema}). */
export function isJsonObjectKeyAllowed(key: string): boolean {
  return key.length <= RUNTIME_LIMITS.jsonKeyCharacters && !hasDisallowedTextControlCharacter(key);
}

export function boundedTextSchema(maximumBytes = RUNTIME_LIMITS.textBytes) {
  return z
    .string()
    .min(1)
    .max(maximumBytes)
    .refine((value) => !hasDisallowedTextControlCharacter(value), {
      message: 'Text contains a forbidden control character',
    })
    .refine((value) => utf8ByteLength(value) <= maximumBytes, {
      message: `Text exceeds the ${maximumBytes}-byte limit`,
    });
}

export const runtimeIdSchema = z
  .string()
  .min(1)
  .max(RUNTIME_LIMITS.idCharacters)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u,
    'Runtime IDs must start with an alphanumeric character and contain only safe ID characters'
  );

export const uiSequenceSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .brand<'UISequence'>();
export type UISequence = z.infer<typeof uiSequenceSchema>;

/**
 * Opaque substrate coordinates are deliberately string-branded and never used
 * by renderer run commands. They cannot be confused with a numeric UI sequence.
 */
export const substrateCursorSchema = z
  .string()
  .min(1)
  .max(RUNTIME_LIMITS.idCharacters)
  .refine((value) => !hasDisallowedTextControlCharacter(value), {
    message: 'Substrate cursor contains a forbidden control character',
  })
  .brand<'SubstrateCursor'>();
export type SubstrateCursor = z.infer<typeof substrateCursorSchema>;

export const generationSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export type JSONValue =
  | null
  | boolean
  | number
  | string
  | readonly JSONValue[]
  | { readonly [key: string]: JSONValue };

type JSONInspection = {
  readonly value: unknown;
  readonly path: (string | number)[];
  readonly depth: number;
  readonly ancestors: ReadonlySet<object>;
};

export const jsonValueSchema = z.unknown().superRefine((root, context) => {
  const pending: JSONInspection[] = [{ value: root, path: [], depth: 0, ancestors: new Set() }];
  let nodes = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    nodes += 1;
    if (nodes > RUNTIME_LIMITS.jsonNodes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: `JSON value exceeds ${RUNTIME_LIMITS.jsonNodes} nodes`,
      });
      return;
    }
    if (current.depth > RUNTIME_LIMITS.jsonDepth) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: `JSON value exceeds depth ${RUNTIME_LIMITS.jsonDepth}`,
      });
      return;
    }

    const value = current.value;
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: current.path,
          message: 'JSON numbers must be finite',
        });
      }
      continue;
    }
    if (typeof value === 'string') {
      if (
        utf8ByteLength(value) > RUNTIME_LIMITS.payloadBytes ||
        hasDisallowedTextControlCharacter(value)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: current.path,
          message: 'JSON string is invalid or too large',
        });
      }
      continue;
    }
    if (typeof value !== 'object') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: 'Value is not JSON-serializable',
      });
      return;
    }
    if (current.ancestors.has(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: 'JSON value cannot contain cycles',
      });
      return;
    }
    const descendants = new Set(current.ancestors);
    descendants.add(value);

    if (Array.isArray(value)) {
      try {
        const length = value.length;
        if (length > RUNTIME_LIMITS.jsonArrayItems) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            fatal: true,
            path: current.path,
            message: `JSON array exceeds ${RUNTIME_LIMITS.jsonArrayItems} items`,
          });
          return;
        }
        if (current.depth >= RUNTIME_LIMITS.jsonDepth && length > 0) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            fatal: true,
            path: current.path,
            message: `JSON value exceeds depth ${RUNTIME_LIMITS.jsonDepth}`,
          });
          return;
        }
        for (let index = 0; index < length; index += 1) {
          if (nodes + pending.length >= RUNTIME_LIMITS.jsonNodes) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              fatal: true,
              path: current.path,
              message: `JSON value exceeds ${RUNTIME_LIMITS.jsonNodes} nodes`,
            });
            return;
          }
          pending.push({
            value: value[index],
            path: [...current.path, index],
            depth: current.depth + 1,
            ancestors: descendants,
          });
        }
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          fatal: true,
          path: current.path,
          message: 'JSON array could not be inspected safely',
        });
        return;
      }
      continue;
    }

    let prototype: object | null;
    const keys: string[] = [];
    try {
      prototype = Object.getPrototypeOf(value);
      // Do not call Object.keys/Reflect.ownKeys here: both fully materialize an
      // attacker-controlled key set. Stop retaining enumerable own keys at the
      // first value beyond the documented cap. Transport adapters must enforce
      // the raw byte cap before this structured inspection runs.
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        keys.push(key);
        if (keys.length > RUNTIME_LIMITS.jsonObjectKeys) break;
      }
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: 'JSON object could not be inspected safely',
      });
      return;
    }
    if (prototype !== Object.prototype && prototype !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: 'JSON objects must be plain objects',
      });
      return;
    }
    if (keys.length > RUNTIME_LIMITS.jsonObjectKeys) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: `JSON object exceeds ${RUNTIME_LIMITS.jsonObjectKeys} keys`,
      });
      return;
    }
    if (current.depth >= RUNTIME_LIMITS.jsonDepth && keys.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        path: current.path,
        message: `JSON value exceeds depth ${RUNTIME_LIMITS.jsonDepth}`,
      });
      return;
    }
    for (const key of keys) {
      if (!isJsonObjectKeyAllowed(key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          fatal: true,
          path: [...current.path, key],
          message: 'JSON object key is invalid or too long',
        });
      }
      if (nodes + pending.length >= RUNTIME_LIMITS.jsonNodes) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          fatal: true,
          path: current.path,
          message: `JSON value exceeds ${RUNTIME_LIMITS.jsonNodes} nodes`,
        });
        return;
      }
      try {
        pending.push({
          value: (value as Record<string, unknown>)[key],
          path: [...current.path, key],
          depth: current.depth + 1,
          ancestors: descendants,
        });
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          fatal: true,
          path: [...current.path, key],
          message: 'JSON property could not be inspected safely',
        });
        return;
      }
    }
  }
}) as z.ZodType<JSONValue>;

export const jsonObjectSchema = jsonValueSchema.refine(
  (value): value is { readonly [key: string]: JSONValue } =>
    value !== null && typeof value === 'object' && !Array.isArray(value),
  { message: 'Expected a JSON object' }
);

export const boundedPayloadSchema = withSerializedByteCap(
  jsonValueSchema,
  RUNTIME_LIMITS.payloadBytes,
  'Payload'
);
