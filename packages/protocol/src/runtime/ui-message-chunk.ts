import { z } from 'zod';
import {
  boundedPayloadSchema,
  boundedTextSchema,
  type JSONValue,
  jsonObjectSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from './limits.js';

/** Stream lifecycle semantics are LOCKED in docs/contracts/w1-runtime.md §3. */

/**
 * Reviewed Zod 3 mirror of the AI SDK 7.0.113 UIMessageChunk subset used by W1.
 * `reset-step` is excluded: core streamText never emits WorkflowAgent rollback chunks.
 * This package intentionally does not import the AI SDK or its Zod 4 runtime.
 */

/** Provider metadata is one object per provider name, never a bare scalar. */
export type ProviderMetadataMirror = {
  readonly [providerName: string]: { readonly [key: string]: JSONValue };
};

const isJsonObject = (value: JSONValue): value is { readonly [key: string]: JSONValue } =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The vendor's `ProviderMetadata` is `Record<string, JSONObject>` — keyed by
 * provider name, with an *object* per provider (ai@7.0.113 `ProviderMetadata` →
 * `SharedV4ProviderMetadata`, @ai-sdk/provider@4.0.18).
 *
 * Mirroring it as a bare JSON object accepted one level too few: `{anthropic:
 * null}` and `{anthropic: 3}` both passed, neither of which the vendor can
 * produce. Under-validating a provider-controlled field on the W1 stream
 * boundary is the failure this mirror exists to prevent, so the nesting is
 * enforced here. The check is layered on `jsonObjectSchema` rather than written
 * as `z.record(...)` so the existing key-length, depth, node-count and
 * control-character bounds all still apply to the outer object.
 */
const providerMetadataSchema = jsonObjectSchema.refine(
  (value): value is ProviderMetadataMirror => Object.values(value).every(isJsonObject),
  { message: 'Provider metadata must map each provider name to an object' }
);
const toolMetadataSchema = jsonObjectSchema;
const optionalProviderMetadata = { providerMetadata: providerMetadataSchema.optional() };

export const AI_SDK_7_UI_MESSAGE_CHUNK_TYPES = [
  'text-start',
  'text-delta',
  'text-end',
  'error',
  'tool-input-start',
  'tool-input-delta',
  'tool-input-available',
  'tool-input-error',
  'tool-approval-request',
  'tool-approval-response',
  'tool-output-available',
  'tool-output-error',
  'tool-output-denied',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'custom',
  'source-url',
  'source-document',
  'file',
  'reasoning-file',
  'data-*',
  'start-step',
  'finish-step',
  'start',
  'finish',
  'abort',
  'message-metadata',
] as const;

export const SAFE_CHUNK_ERROR_TEXT = {
  model: 'The model stream did not complete.',
  toolInput: 'The tool input could not be prepared.',
  toolOutput: 'The tool did not complete.',
  abort: 'The run was stopped.',
} as const;

export type SafeChunkErrorKind = keyof typeof SAFE_CHUNK_ERROR_TEXT;

/** Maps arbitrary provider/tool failures without inspecting or reflecting them. */
export function mapToSafeChunkErrorText(kind: SafeChunkErrorKind, _cause: unknown): string {
  return SAFE_CHUNK_ERROR_TEXT[kind];
}

const chunkStringSchema = (maximumBytes = RUNTIME_LIMITS.textBytes) =>
  z.union([z.literal(''), boundedTextSchema(maximumBytes)]);

const mediaTypeSchema = z
  .string()
  .min(3)
  .max(255)
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u, 'Invalid media type');

const safeHttpsUrlSchema = z
  .string()
  .min(9)
  .max(2_048)
  .regex(/^https:\/\/[^\s/?#@]+(?::\d+)?(?:[/?#][^\s]*)?$/u, 'Expected credential-free HTTPS URL');
const safeResourceUrlSchema = z.union([
  safeHttpsUrlSchema,
  z
    .string()
    .min(1)
    .max(2_048)
    .regex(/^worksmith-artifact:\/\/[A-Za-z0-9][A-Za-z0-9._~!$&'()*+,;=:@/-]*$/u),
  z
    .string()
    .min(1)
    .max(RUNTIME_LIMITS.payloadBytes)
    .regex(/^data:[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+;base64,[A-Za-z0-9+/=]*$/u),
]);

const textStartSchema = z
  .object({ type: z.literal('text-start'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const textDeltaSchema = z
  .object({
    type: z.literal('text-delta'),
    id: runtimeIdSchema,
    delta: chunkStringSchema(),
    ...optionalProviderMetadata,
  })
  .strict();
const textEndSchema = z
  .object({ type: z.literal('text-end'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const reasoningStartSchema = z
  .object({ type: z.literal('reasoning-start'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();
const reasoningDeltaSchema = z
  .object({
    type: z.literal('reasoning-delta'),
    id: runtimeIdSchema,
    delta: chunkStringSchema(),
    ...optionalProviderMetadata,
  })
  .strict();
const reasoningEndSchema = z
  .object({ type: z.literal('reasoning-end'), id: runtimeIdSchema, ...optionalProviderMetadata })
  .strict();

const toolInputCommon = {
  toolCallId: runtimeIdSchema,
  toolName: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u),
  providerExecuted: z.boolean().optional(),
  providerMetadata: providerMetadataSchema.optional(),
  toolMetadata: toolMetadataSchema.optional(),
  dynamic: z.boolean().optional(),
  title: boundedTextSchema(1_024).optional(),
};

const toolInputStartSchema = z
  .object({ type: z.literal('tool-input-start'), ...toolInputCommon })
  .strict();
const toolInputDeltaSchema = z
  .object({
    type: z.literal('tool-input-delta'),
    toolCallId: runtimeIdSchema,
    inputTextDelta: chunkStringSchema(),
  })
  .strict();
const toolInputAvailableSchema = z
  .object({
    type: z.literal('tool-input-available'),
    ...toolInputCommon,
    input: boundedPayloadSchema,
  })
  .strict();
export const toolInputErrorChunkSchema = z
  .object({
    type: z.literal('tool-input-error'),
    ...toolInputCommon,
    input: boundedPayloadSchema,
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.toolInput),
  })
  .strict();

const toolOutputCommon = {
  toolCallId: runtimeIdSchema,
  providerExecuted: z.boolean().optional(),
  providerMetadata: providerMetadataSchema.optional(),
  toolMetadata: toolMetadataSchema.optional(),
  dynamic: z.boolean().optional(),
};
const toolOutputAvailableSchema = z
  .object({
    type: z.literal('tool-output-available'),
    ...toolOutputCommon,
    output: boundedPayloadSchema,
    preliminary: z.boolean().optional(),
  })
  .strict();
export const toolOutputErrorChunkSchema = z
  .object({
    type: z.literal('tool-output-error'),
    ...toolOutputCommon,
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.toolOutput),
  })
  .strict();
const toolOutputDeniedSchema = z
  .object({ type: z.literal('tool-output-denied'), toolCallId: runtimeIdSchema })
  .strict();

const finishReasonSchema = z.enum([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
]);

const toolApprovalRequestSchema = z
  .object({
    type: z.literal('tool-approval-request'),
    approvalId: runtimeIdSchema,
    toolCallId: runtimeIdSchema,
    approvalDescriptor: boundedPayloadSchema.optional(),
    inputSchemaInput: boundedPayloadSchema.optional(),
    reason: boundedTextSchema(1_024).optional(),
    isAutomatic: z.boolean().optional(),
    signature: chunkStringSchema(1_024).optional(),
  })
  .strict();
const toolApprovalResponseSchema = z
  .object({
    type: z.literal('tool-approval-response'),
    approvalId: runtimeIdSchema,
    approved: z.boolean(),
    reason: boundedTextSchema(1_024).optional(),
    providerExecuted: z.boolean().optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const customSchema = z
  .object({
    type: z.literal('custom'),
    // The existing regex guarantees the SDK's dotted-kind template type.
    kind: z
      .string()
      .min(3)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/u) as z.ZodType<
      `${string}.${string}`,
      z.ZodStringDef,
      string
    >,
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const sourceUrlSchema = z
  .object({
    type: z.literal('source-url'),
    sourceId: runtimeIdSchema,
    url: safeHttpsUrlSchema,
    title: boundedTextSchema(1_024).optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const sourceDocumentSchema = z
  .object({
    type: z.literal('source-document'),
    sourceId: runtimeIdSchema,
    mediaType: mediaTypeSchema,
    title: boundedTextSchema(1_024),
    filename: boundedTextSchema(1_024).optional(),
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const fileSchema = z
  .object({
    type: z.literal('file'),
    url: safeResourceUrlSchema,
    mediaType: mediaTypeSchema,
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
const reasoningFileSchema = z
  .object({
    type: z.literal('reasoning-file'),
    url: safeResourceUrlSchema,
    mediaType: mediaTypeSchema,
    providerMetadata: providerMetadataSchema.optional(),
  })
  .strict();
/**
 * Accepts exactly the `data-*` family. The pattern already guarantees every
 * accepted value starts with `data-`, but a Zod 3 `ZodString` cannot carry that
 * into the inferred type, so the `data-*` member would infer `type: string`.
 *
 * That is not cosmetic: a union member whose discriminant is `string` is never
 * excluded by `chunk.type === '…'`, so it silently survives into every narrowed
 * arm and merges its own optional fields in — which is exactly how
 * `ui-message-lifecycle.ts` ended up reading `chunk.id` as `string | undefined`
 * and `chunk.toolCallId` as missing. The assertion below (sound by the pattern
 * on the same expression, and asserted at runtime by the `data-*` conformance
 * tests) restores the real discriminated union and matches the vendor, which
 * types this member as `` `data-${NAME}` `` (ai@7.0.113 `DataUIMessageChunk`).
 *
 * Runtime behaviour is unchanged: this is a type assertion, not a new check.
 */
const dataChunkTypeSchema = z
  .string()
  .regex(/^data-[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u) as z.ZodType<
  `data-${string}`,
  z.ZodStringDef,
  string
>;

const dataSchema = z
  .object({
    type: dataChunkTypeSchema,
    id: runtimeIdSchema.optional(),
    data: boundedPayloadSchema,
    transient: z.boolean().optional(),
  })
  .strict();

export const modelErrorChunkSchema = z
  .object({
    type: z.literal('error'),
    errorText: z.literal(SAFE_CHUNK_ERROR_TEXT.model),
  })
  .strict();
export type ModelErrorChunk = z.infer<typeof modelErrorChunkSchema>;

export const abortChunkSchema = z
  .object({
    type: z.literal('abort'),
    reason: z.literal(SAFE_CHUNK_ERROR_TEXT.abort).optional(),
  })
  .strict();
export type AbortChunk = z.infer<typeof abortChunkSchema>;

export const uiMessageChunkSchema = withSerializedByteCap(
  z.union([
    z
      .object({
        type: z.literal('start'),
        messageId: runtimeIdSchema.optional(),
        messageMetadata: boundedPayloadSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal('start-step') }).strict(),
    z.object({ type: z.literal('finish-step') }).strict(),
    textStartSchema,
    textDeltaSchema,
    textEndSchema,
    reasoningStartSchema,
    reasoningDeltaSchema,
    reasoningEndSchema,
    toolInputStartSchema,
    toolInputDeltaSchema,
    toolInputAvailableSchema,
    toolInputErrorChunkSchema,
    toolApprovalRequestSchema,
    toolApprovalResponseSchema,
    toolOutputAvailableSchema,
    toolOutputErrorChunkSchema,
    toolOutputDeniedSchema,
    customSchema,
    sourceUrlSchema,
    sourceDocumentSchema,
    fileSchema,
    reasoningFileSchema,
    dataSchema,
    modelErrorChunkSchema,
    abortChunkSchema,
    z
      .object({
        type: z.literal('finish'),
        finishReason: finishReasonSchema.optional(),
        messageMetadata: boundedPayloadSchema.optional(),
      })
      .strict(),
    z
      .object({ type: z.literal('message-metadata'), messageMetadata: boundedPayloadSchema })
      .strict(),
  ]),
  RUNTIME_LIMITS.chunkBytes,
  'UI message chunk'
);
export type UIMessageChunk = z.infer<typeof uiMessageChunkSchema>;

export type ToolInputErrorChunk = z.infer<typeof toolInputErrorChunkSchema>;
export type ToolOutputErrorChunk = z.infer<typeof toolOutputErrorChunkSchema>;

/** Exact union of error-bearing chunks allowed to cross the W1 UI boundary. */
export const safeChunkErrorSchema = z.union([
  modelErrorChunkSchema,
  toolInputErrorChunkSchema,
  toolOutputErrorChunkSchema,
  abortChunkSchema,
]);

/** Canonical constructors ignore arbitrary causes and validate all caller fields. */
export function createSafeModelErrorChunk(_cause: unknown): ModelErrorChunk {
  return modelErrorChunkSchema.parse({
    type: 'error',
    errorText: SAFE_CHUNK_ERROR_TEXT.model,
  });
}

export function createSafeToolInputErrorChunk(
  fields: Omit<ToolInputErrorChunk, 'type' | 'errorText'>,
  _cause: unknown
): ToolInputErrorChunk {
  return toolInputErrorChunkSchema.parse({
    ...fields,
    type: 'tool-input-error',
    errorText: SAFE_CHUNK_ERROR_TEXT.toolInput,
  });
}

export function createSafeToolOutputErrorChunk(
  fields: Omit<ToolOutputErrorChunk, 'type' | 'errorText'>,
  _cause: unknown
): ToolOutputErrorChunk {
  return toolOutputErrorChunkSchema.parse({
    ...fields,
    type: 'tool-output-error',
    errorText: SAFE_CHUNK_ERROR_TEXT.toolOutput,
  });
}

export function createSafeAbortChunk(_cause: unknown): AbortChunk {
  return abortChunkSchema.parse({ type: 'abort', reason: SAFE_CHUNK_ERROR_TEXT.abort });
}

/** Prefix of a durable write refused by the chunk shape; read back by the turn loop. */
export const UI_MESSAGE_CHUNK_SHAPE_REFUSAL_PREFIX = 'AI message chunk shape is invalid: ';

/**
 * Which rule of {@link uiMessageChunkSchema} a chunk breaks, or `undefined` when
 * it parses. The chunk schema is a union, so zod reports every branch; this
 * names the branch for the chunk's own `type` and its first issue, as
 * `<type>.<top-level field>: <rule>`. Only the top-level field is named — a
 * deeper path would walk into model-authored keys — and the rule text is the
 * schema's own message, so the result carries no chunk content.
 */
export function describeUiMessageChunkRefusal(chunk: unknown): string | undefined {
  const parsed = uiMessageChunkSchema.safeParse(chunk);
  if (parsed.success) return undefined;
  const type =
    typeof chunk === 'object' && chunk !== null && 'type' in chunk && typeof chunk.type === 'string'
      ? chunk.type.slice(0, 64)
      : 'unknown';
  const [first] = parsed.error.issues;
  const branchIssues =
    first?.code === z.ZodIssueCode.invalid_union
      ? first.unionErrors.find((branch) => branch.issues.every((issue) => issue.path[0] !== 'type'))
          ?.issues
      : parsed.error.issues;
  const issue = branchIssues?.[0];
  if (issue === undefined) return `${type}: no chunk rule accepts this type`;
  const field = typeof issue.path[0] === 'string' ? `.${issue.path[0]}` : '';
  return `${type}${field}: ${issue.message}`;
}

/**
 * The durable stream's chunk parse. A refused chunk throws an error that names
 * the rule it broke (see {@link describeUiMessageChunkRefusal}), so an attempt
 * the stream stops says why instead of carrying a bare validation failure.
 */
export function parseDurableUiMessageChunk(chunk: unknown): UIMessageChunk {
  const parsed = uiMessageChunkSchema.safeParse(chunk);
  if (parsed.success) return parsed.data;
  const rule = describeUiMessageChunkRefusal(chunk) ?? 'unknown rule';
  throw new Error(`${UI_MESSAGE_CHUNK_SHAPE_REFUSAL_PREFIX}${rule}`);
}

/**
 * L1-7c: the quiet `data-*` part a model step opens with when it was re-sent
 * because its stream dropped after the reply had started. The retried reply
 * replaces the dropped words; this part marks where they were, in the live
 * stream and in the settled transcript alike. It is UI-only: no model message
 * ever carries it.
 */
export const CONNECTION_DROP_PART_TYPE = 'data-connection-drop' as const;
