import { z } from 'zod';
import { RUNTIME_LIMITS, withSerializedByteCap } from './limits.js';

/** Credential authority is LOCKED in docs/contracts/w1-runtime.md §5. */

export const RUNTIME_PROVIDER_IDS = [
  'qwen',
  'anthropic',
  'bedrock',
  'byteplus',
  'cline-pass',
  'cerebras',
  'deepseek',
  'fireworks',
  'groq',
  'kilo',
  'copilot',
  'commandcode',
  'gemini',
  'kiro',
  'minimax',
  'xiaomi',
  'mistral',
  'moonshot',
  'nous',
  'nvidia',
  'llamacpp',
  'lmstudio',
  'ollama',
  'ollama-cloud',
  'openai',
  'pioneer',
  'opencode-go',
  'opencode-zen',
  'openrouter',
  'xai',
  'zai',
] as const;

export const runtimeProviderIdSchema = z.enum(RUNTIME_PROVIDER_IDS);
export type RuntimeProviderId = z.infer<typeof runtimeProviderIdSchema>;

export const runtimeModelIdSchema = z
  .string()
  .min(1)
  .max(RUNTIME_LIMITS.modelIdCharacters)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+@-]*$/u, 'Invalid model ID')
  .refine((value) => !value.includes('://'), 'Model IDs cannot be URLs');

const probabilitySchema = z.number().finite().min(0).max(1);
const temperatureSchema = z.number().finite().min(0).max(2);
const outputTokensSchema = z.number().int().positive().max(1_000_000);
const budgetTokensSchema = z.number().int().nonnegative().max(1_000_000);

export const commonProviderOptionsSchema = z
  .object({
    maxOutputTokens: outputTokensSchema.optional(),
    temperature: temperatureSchema.optional(),
    topP: probabilitySchema.optional(),
  })
  .strict();

export const anthropicProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    topK: z.number().int().positive().max(500).optional(),
    reasoningBudgetTokens: budgetTokensSchema.optional(),
  })
  .strict();

export const openAIProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
    parallelToolCalls: z.boolean().optional(),
  })
  .strict();

export const googleProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    topK: z.number().int().positive().max(500).optional(),
    thinkingBudget: budgetTokensSchema.optional(),
  })
  .strict();

export const localProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    topK: z.number().int().positive().max(500).optional(),
    seed: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
  })
  .strict();

/**
 * Every option is an allowlisted non-secret scalar. URL, header, token, key,
 * auth, and arbitrary nested option bags have no representable field.
 */
export const providerOptionsSchema = withSerializedByteCap(
  z.union([
    anthropicProviderOptionsSchema,
    openAIProviderOptionsSchema,
    googleProviderOptionsSchema,
    localProviderOptionsSchema,
    commonProviderOptionsSchema,
  ]),
  RUNTIME_LIMITS.providerOptionsBytes,
  'Provider options'
);
export type ProviderOptions = z.infer<typeof providerOptionsSchema>;

const providerOptionProfile = (providerId: RuntimeProviderId) => {
  if (providerId === 'anthropic') return anthropicProviderOptionsSchema;
  if (providerId === 'openai') return openAIProviderOptionsSchema;
  if (providerId === 'gemini') return googleProviderOptionsSchema;
  if (providerId === 'llamacpp' || providerId === 'lmstudio' || providerId === 'ollama') {
    return localProviderOptionsSchema;
  }
  return commonProviderOptionsSchema;
};

const addProviderOptionIssues = (
  providerId: RuntimeProviderId,
  options: ProviderOptions,
  context: z.RefinementCtx
): void => {
  const result = providerOptionProfile(providerId).safeParse(options);
  if (result.success) return;
  result.error.issues.forEach((issue) => {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['options', ...issue.path],
      message: `Option is not allowed for ${providerId}`,
    });
  });
};

/** Renderer-safe model selection. Credential authority is intentionally absent. */
export const providerSelectionSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    options: providerOptionsSchema,
  })
  .strict()
  .superRefine(({ options, providerId }, context) => {
    addProviderOptionIssues(providerId, options, context);
  });
export type ProviderSelection = z.infer<typeof providerSelectionSchema>;

export const providerKeyReferenceSchema = z
  .string()
  .min(1)
  .max(192)
  .regex(
    /^(?:keychain|safe-storage):provider:[A-Za-z0-9][A-Za-z0-9._:-]*$/u,
    'Provider key references must be app-generated provider handles'
  );

/**
 * Trusted, serializable execution descriptor. The utility stamps keyReference
 * after parsing the renderer's ProviderSelection. Keyless providers still use
 * an app-generated no-credential handle so the trusted shape stays uniform.
 */
export const providerDescriptorSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    keyReference: providerKeyReferenceSchema,
    options: providerOptionsSchema,
  })
  .strict()
  .superRefine(({ options, providerId }, context) => {
    addProviderOptionIssues(providerId, options, context);
  });
export type ProviderDescriptor = z.infer<typeof providerDescriptorSchema>;
