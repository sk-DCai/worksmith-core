import { z } from 'zod';
import { sessionRefusalDetailSchema } from './private-test-account.js';

export const MANAGED_ATTEMPT_MAX_BYTES = 512 * 1_024;
export const MANAGED_STREAM_MAX_BYTES = 2 * 1_024 * 1_024;
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/u);
const text = z.string().max(MANAGED_ATTEMPT_MAX_BYTES);
const jsonValue = z.unknown().refine((value) => value !== undefined);
const name = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);
// Only signed thinking continuity is permitted from provider metadata. This
// cannot select credentials, endpoints, provider tools, routing or call options.
// `redactedContent` is the documented Bedrock `ReasoningContentBlock` member
// (OpenAI models on Bedrock return their encrypted reasoning there, surfaced by
// @ai-sdk/amazon-bedrock 5.0.59 as `amazonBedrock.redactedContent`); it is
// carried opaquely, next to the older `redactedReasoning.data` shape, and is
// never decoded or renamed because the provider replays it byte-for-byte.
const thinking = z
  .object({
    signature: text.optional(),
    redactedData: text.optional(),
    redactedContent: text.optional(),
  })
  .strict();
export const managedThinkingMetadataSchema = z
  .object({
    anthropic: thinking.optional(),
    amazonBedrock: thinking.optional(),
    bedrock: thinking.optional(),
    openai: z.object({ reasoningEncryptedContent: text.optional() }).strict().optional(),
    google: z.object({ thoughtSignature: text.optional() }).strict().optional(),
  })
  .strict();
const textPart = z.object({ type: z.literal('text'), text }).strict();
const reasoningPart = z
  .object({
    type: z.literal('reasoning'),
    text,
    providerOptions: managedThinkingMetadataSchema.optional(),
  })
  .strict();
const toolCall = z
  .object({
    type: z.literal('tool-call'),
    toolCallId: id,
    toolName: name,
    input: jsonValue,
  })
  .strict();
const toolOutput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), value: text }).strict(),
  z.object({ type: z.literal('error-text'), value: text }).strict(),
  z.object({ type: z.literal('json'), value: jsonValue }).strict(),
  z.object({ type: z.literal('error-json'), value: jsonValue }).strict(),
  z.object({ type: z.literal('execution-denied'), reason: text.optional() }).strict(),
  z.object({ type: z.literal('content'), value: z.array(textPart).max(256) }).strict(),
]);
const toolResult = z
  .object({
    type: z.literal('tool-result'),
    toolCallId: id,
    toolName: name,
    output: toolOutput,
  })
  .strict();
export const managedPromptSchema = z
  .array(
    z.discriminatedUnion('role', [
      z.object({ role: z.literal('system'), content: text }).strict(),
      z.object({ role: z.literal('user'), content: z.array(textPart).max(256) }).strict(),
      z
        .object({
          role: z.literal('assistant'),
          content: z.array(z.union([textPart, reasoningPart, toolCall])).max(256),
        })
        .strict(),
      z.object({ role: z.literal('tool'), content: z.array(toolResult).max(256) }).strict(),
    ])
  )
  .min(1)
  .max(512);

/** One provider generation. No account ID, secret, URL or opaque options bag. */
export const managedAttemptRequestSchema = z
  .object({
    version: z.literal(1),
    runId: id,
    attemptId: id,
    stepIndex: z.number().int().min(0).max(10_000),
    modelId: z.string().min(1).max(128),
    prompt: managedPromptSchema,
    maxOutputTokens: z.number().int().min(1).max(16_384),
    reasoning: z.enum(['provider-default', 'none', 'low', 'medium', 'high']).optional(),
    tools: z
      .array(
        z
          .object({
            type: z.literal('function'),
            name,
            description: text.optional(),
            inputSchema: z.record(z.unknown()),
          })
          .strict()
      )
      .max(128)
      .optional(),
    toolChoice: z
      .union([
        z.object({ type: z.enum(['auto', 'none', 'required']) }).strict(),
        z.object({ type: z.literal('tool'), toolName: name }).strict(),
      ])
      .optional(),
  })
  .strict();
export type ManagedAttemptRequest = z.infer<typeof managedAttemptRequestSchema>;

/** Setup is a separately authorized operation, never a fabricated runtime run. */
export const managedSetupAttemptRequestSchema = managedAttemptRequestSchema
  .omit({ runId: true })
  .extend({
    subject: z.object({ kind: z.literal('agent_setup'), operationId: id }).strict(),
    stepIndex: z.number().int().min(0).max(1),
    tools: z.array(z.never()).max(0).optional(),
    toolChoice: z.object({ type: z.literal('none') }).strict(),
  })
  .strict();
export type ManagedSetupAttemptRequest = z.infer<typeof managedSetupAttemptRequestSchema>;
export const managedServiceAttemptRequestSchema = z.union([
  managedAttemptRequestSchema,
  managedSetupAttemptRequestSchema,
]);
export type ManagedServiceAttemptRequest = z.infer<typeof managedServiceAttemptRequestSchema>;

const count = z.number().int().nonnegative().safe().optional();
export const managedUsageSchema = z.object({
  inputTokens: z.object({ total: count, noCache: count, cacheRead: count, cacheWrite: count }),
  outputTokens: z.object({ total: count, text: count, reasoning: count }),
});
export const managedRouteSchema = z.object({
  requestedProvider: z.enum(['bedrock', 'gateway']),
  actualProvider: z.string().max(128).nullable(),
  actualModel: z.string().max(128).nullable(),
  credentialType: z.enum(['byok', 'system']).nullable(),
});
/**
 * Why an attempt did not complete. A fixed, coarse vocabulary: never a provider
 * message, response body or token. Only a verified whole-request rejection
 * before the upstream stream opens is `provider_refused` and leaves its run
 * re-attemptable. A lack of received content does not establish non-dispatch.
 */
export const managedAttemptFailureSchema = z.enum([
  /** The provider declined the whole request and generated nothing. */
  'provider_refused',
  /** The provider could not be reached or answered 5xx before generating. */
  'provider_unavailable',
  /** The upstream stream failed, including before its first content arrived. */
  'stream_error',
  /** The service's own attempt timeout fired. */
  'timeout',
  /** The caller went away. */
  'interrupted',
  /** A limit or persistence failure on this side of the boundary. */
  'service_error',
]);
export type ManagedAttemptFailure = z.infer<typeof managedAttemptFailureSchema>;

export const managedAttemptDiagnosticSchema = z
  .object({
    attemptId: id,
    /**
     * `refused` is a verified whole-request rejection before the upstream stream
     * opened, so the run stays open. `unknown` keeps its meaning —
     * the outcome, and therefore the spend, cannot be established.
     */
    state: z.enum(['completed', 'unknown', 'refused']),
    /** Present on a non-completed attempt so the desktop can say why. */
    failure: managedAttemptFailureSchema.optional(),
    usage: managedUsageSchema.nullable(),
    route: managedRouteSchema,
    mediaQuantity: z.number().finite().nonnegative().max(1000000).optional(),
    gatewayGenerationId: z.string().max(256).nullable(),
    gatewayCost: z
      .string()
      .regex(/^\d+(\.\d+)?$/u)
      .max(64)
      .nullable(),
  })
  .strict();
export type ManagedAttemptDiagnostic = z.infer<typeof managedAttemptDiagnosticSchema>;

const block = { id, providerMetadata: managedThinkingMetadataSchema.optional() };
/** Deliberate text/reasoning/function-tool subset of the pinned SDK v4 stream. */
export const managedModelPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stream-start'), warnings: z.array(z.never()).max(0) }),
  z.object({ type: z.literal('text-start'), ...block }),
  z.object({ type: z.literal('text-delta'), ...block, delta: text }),
  z.object({ type: z.literal('text-end'), ...block }),
  z.object({ type: z.literal('reasoning-start'), ...block }),
  z.object({ type: z.literal('reasoning-delta'), ...block, delta: text }),
  z.object({ type: z.literal('reasoning-end'), ...block }),
  z.object({ type: z.literal('tool-input-start'), id, toolName: name }),
  z.object({ type: z.literal('tool-input-delta'), id, delta: text }),
  z.object({ type: z.literal('tool-input-end'), id }),
  z.object({ type: z.literal('tool-call'), toolCallId: id, toolName: name, input: text }),
  z.object({
    type: z.literal('finish'),
    usage: managedUsageSchema,
    finishReason: z.object({
      unified: z.enum(['stop', 'length', 'content-filter', 'tool-calls', 'error', 'other']),
      raw: z.string().max(128).optional(),
    }),
  }),
]);
export const managedAttemptEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('part'), part: managedModelPartSchema }).strict(),
  z.object({ type: z.literal('diagnostic'), diagnostic: managedAttemptDiagnosticSchema }).strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.enum(['attempt_outcome_unknown', 'attempt_refused']),
    })
    .strict(),
]);
export type ManagedAttemptEvent = z.infer<typeof managedAttemptEventSchema>;
export const managedAttemptErrorSchema = z
  .object({
    error: z.enum([
      'validation_error',
      'reauthentication_required',
      'tester_not_allowed',
      'runtime_unavailable',
      'model_unavailable',
      'attempt_conflict',
      'attempt_in_progress',
      'attempt_outcome_unknown',
      'attempt_refused',
      'test_limit_exceeded',
      'credit_exhausted',
    ]),
    dispatch: z.enum(['not_dispatched', 'unknown']),
    diagnostic: managedAttemptDiagnosticSchema.optional(),
    /** Present when a session was refused, so the same word reaches the desktop here too. */
    detail: sessionRefusalDetailSchema.optional(),
  })
  .strict();
/** Named `Body` because agent-core owns the `ManagedAttemptError` exception class. */
export type ManagedAttemptErrorBody = z.infer<typeof managedAttemptErrorSchema>;
