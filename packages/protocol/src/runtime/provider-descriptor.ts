import { z } from 'zod';
import {
  BEDROCK_ANTHROPIC_REASONING_EFFORTS,
  BEDROCK_SOL_REASONING_EFFORTS,
  BUDGET_TOKENS_BY_ID,
  type EffortId,
} from './effort-capability.js';
import { RUNTIME_LIMITS, withSerializedByteCap } from './limits.js';

/** Credential authority is LOCKED in docs/contracts/w1-runtime.md §5. */

export const PERSONAL_RUNTIME_PROVIDER_IDS = [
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
  /**
   * The ChatGPT SUBSCRIPTION seat (D-52), distinct from `openai` on purpose.
   * They are the same vendor and not the same source: one is a pasted API key
   * billed per token against `api.openai.com/v1`, the other is an OAuth seat
   * with a quota, `interactive_only` terms and the Responses API at
   * `chatgpt.com/backend-api/codex`. Collapsing them onto one id would put two
   * provider rows behind one lookup, and every `rows.find(byProviderId)` in the
   * source model would then answer with whichever was declared first.
   */
  'openai-chatgpt',
  'pioneer',
  'opencode-go',
  'opencode-zen',
  'openrouter',
  'xai',
  'zai',
] as const;

export const RUNTIME_PROVIDER_IDS = [
  ...PERSONAL_RUNTIME_PROVIDER_IDS,
  'worksmith-managed',
] as const;
export const personalRuntimeProviderIdSchema = z.enum(PERSONAL_RUNTIME_PROVIDER_IDS);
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

/** The GPT-6 Sol Bedrock profiles, whose effort is Converse `reasoning.effort`. */
export function isBedrockSolEffortModel(modelId: string): boolean {
  return modelId === 'us.openai.gpt-6-sol' || modelId === 'global.openai.gpt-6-sol';
}

/** The Claude Opus 5.5 Bedrock profiles, whose effort drives adaptive thinking (M-1). */
export function isBedrockAdaptiveEffortModel(modelId: string): boolean {
  return (
    modelId === 'global.anthropic.claude-opus-5-5' || modelId === 'us.anthropic.claude-opus-5-5'
  );
}

/**
 * A route's own default effort, used when a run or a new agent names none: medium
 * for both Bedrock effort routes. Claude Opus 5.5 since CL-782 (Saad 2026-09-28:
 * "opus 5.5 inside worksmith should be run on low or medium effort"); GPT-6 Sol
 * since CL-1742, which overrides CL-782's "Sol keeps its own default" ('high',
 * L2-2e). `undefined` for every other route, which keeps its caller's own default.
 */
export function defaultEffortFor(providerId: string, modelId: string): 'medium' | undefined {
  if (providerId !== 'bedrock') return undefined;
  if (isBedrockAdaptiveEffortModel(modelId) || isBedrockSolEffortModel(modelId)) return 'medium';
  return undefined;
}

/**
 * The effort a route's request carries for a run that asks for `requested`: the
 * run's own, else the route's default ({@link defaultEffortFor}). GPT-5.6 Sol on
 * Bedrock accepts only 'high' (L2-2e), so its request carries 'high' whatever the
 * run asks for. That route has left the catalogue and the transport refuses it
 * (MODEL-NO-HIGH-1); this line stays as the backstop that keeps fallback off it.
 * `undefined` when the request carries none. The Bedrock transport sends exactly
 * this, and source failover reads it to skip a rung that would run above the
 * agent's effort (EFFORT-HONOUR-1).
 */
export function sentEffortFor(
  providerId: string,
  modelId: string,
  requested: string | undefined
): string | undefined {
  if (providerId === 'bedrock' && modelId === 'us.openai.gpt-5.6-sol') return 'high';
  return requested ?? defaultEffortFor(providerId, modelId);
}

/**
 * The options a run's descriptor records: the given options, plus the route's
 * default effort when the route has one and the options name none. The Bedrock
 * transport sends that default anyway (`bedrockRequiredProviderOptions`), so
 * writing it here changes no request; it makes the record name the effort that
 * went out (EFFORT-DESCRIPTOR-1). Every other route's options come back as given.
 */
export function withRouteDefaultEffort(
  providerId: string,
  modelId: string,
  options: ProviderOptions
): ProviderOptions {
  const effort = defaultEffortFor(providerId, modelId);
  if (effort === undefined || ('reasoningEffort' in options && options.reasoningEffort))
    return options;
  return { ...options, reasoningEffort: effort };
}

/**
 * The efforts the product offers and runs (Saad, 2026-09-28: low or medium, never
 * high). The catalogue offers exactly these, so every effort picker does too.
 */
export const PRODUCT_EFFORTS = ['light', 'medium'] as const satisfies readonly EffortId[];

/** An effort as the product runs it: light stays light; anything above medium is medium. */
export function productEffort(effort: EffortId): (typeof PRODUCT_EFFORTS)[number] {
  return effort === 'light' ? 'light' : 'medium';
}

/**
 * The effort the product runs an agent at, in the routes' own words ('low' is
 * 'light'). Both Bedrock effort routes accept both values.
 */
export function productReasoningEffort(agentEffort: EffortId): 'low' | 'medium' {
  return productEffort(agentEffort) === 'light' ? 'low' : 'medium';
}

/**
 * The effort a model whose ladder is `allowed` runs a saved `requested` effort at:
 * as saved when the model offers it, else capped to {@link productEffort} when the
 * model offers that, else the model's first offered effort. `undefined` for a model
 * that offers none, so each caller keeps its own answer for an inert effort.
 * Without the cap, an effort saved above medium (an old agent, a chat pin, a task
 * link) fell to the first rung, light, once the ladder stopped at medium.
 */
export function effortWithin(
  allowed: readonly EffortId[],
  requested: EffortId
): EffortId | undefined {
  if (allowed.includes(requested)) return requested;
  const capped = productEffort(requested);
  return allowed.includes(capped) ? capped : allowed[0];
}

/** Least to most reasoning, across every route's `reasoningEffort` vocabulary. */
export const REASONING_EFFORT_LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The effort ceiling a process runs under (CL-1975). 'product' is EFFORT-CEILING-2:
 * medium for every model. 'eval-sol-high' is the one eval-only exception (Saad,
 * 2026-10-08: "use sol 6.1 at high"): GPT-6.1 Sol on Bedrock (`us.openai.gpt-6-sol`)
 * may run at high, and every other model stays at medium. Only the desktop main
 * process grants it, to an unpackaged build launched with WORKSMITH_EVAL_SOL_HIGH=1
 * (main/eval-effort-ceiling.ts); nothing a user can reach selects it.
 */
export type EffortCeiling = 'product' | 'eval-sol-high';

/** The most `reasoningEffort` a request to this model may carry under `ceiling`. */
export function topReasoningEffort(
  providerId: string,
  modelId: string,
  ceiling: EffortCeiling = 'product'
): 'medium' | 'high' {
  return ceiling === 'eval-sol-high' &&
    providerId === 'bedrock' &&
    modelId === 'us.openai.gpt-6-sol'
    ? 'high'
    : 'medium';
}

/** Whether a route's `reasoningEffort` is above `top` on {@link REASONING_EFFORT_LADDER}. */
const above = (effort: string | undefined, top: 'medium' | 'high'): boolean =>
  effort !== undefined &&
  REASONING_EFFORT_LADDER.indexOf(effort) > REASONING_EFFORT_LADDER.indexOf(top);

/** Whether a thinking budget is above the medium one, the most either budget family is sent. */
const overMediumBudget = (tokens: number | undefined): boolean =>
  tokens !== undefined && tokens > BUDGET_TOKENS_BY_ID.medium;

/**
 * A route's options with any effort above medium brought down to medium: a
 * `reasoningEffort` above medium becomes 'medium', and a thinking budget above
 * medium's becomes medium's. Lower efforts come back as given. Managed options
 * are capped too (MANAGED-MODEL-1); its server also clamps every request to low or
 * medium, for older desktops. The same object comes back when nothing changes.
 * `top` is medium unless {@link topReasoningEffort} allows high for this model
 * (CL-1975); it raises only the `reasoningEffort` ceiling, never a budget's.
 */
export function withinProductOptions(
  options: ProviderOptions,
  top: 'medium' | 'high' = 'medium'
): ProviderOptions {
  const capped = {
    ...('reasoningEffort' in options && above(options.reasoningEffort, top)
      ? { reasoningEffort: top }
      : {}),
    ...('reasoningBudgetTokens' in options && overMediumBudget(options.reasoningBudgetTokens)
      ? { reasoningBudgetTokens: BUDGET_TOKENS_BY_ID.medium }
      : {}),
    ...('thinkingBudget' in options && overMediumBudget(options.thinkingBudget)
      ? { thinkingBudget: BUDGET_TOKENS_BY_ID.medium }
      : {}),
  };
  return Object.keys(capped).length === 0 ? options : { ...options, ...capped };
}

/**
 * THE product's effort ceiling (EFFORT-CEILING-2): the descriptor a dispatch
 * builds its model from, managed or not, its options passed through
 * {@link withinProductOptions}. The model resolver applies it to every dispatch,
 * so nothing reaches a provider above medium whatever was saved, recorded or
 * resumed. The same object comes back when nothing changes. The only exception
 * is an eval launch's `ceiling` ({@link EffortCeiling}): GPT-6.1 Sol at high.
 */
export function withinProductEffort<T extends ProviderDescriptor>(
  descriptor: T,
  ceiling?: EffortCeiling
): T {
  const options = withinProductOptions(
    descriptor.options,
    topReasoningEffort(descriptor.providerId, descriptor.modelId, ceiling)
  );
  return options === descriptor.options ? descriptor : { ...descriptor, options };
}

/**
 * The options a run's descriptor records (EFFORT-HONOUR-1). Options that name an
 * effort keep it: the composer, first use and automations already chose one.
 * Otherwise, on a route with its own default effort, the run takes its AGENT's
 * effort, clamped by {@link productReasoningEffort}, so a start with empty
 * options (the eval runner, the own-key unattended start) never runs at the
 * route's default when the agent asked for less. With no agent effort known the
 * route's default applies ({@link withRouteDefaultEffort}). Either way the record
 * ends at the product's ceiling ({@link withinProductOptions}, EFFORT-TIDY-1), so
 * it names the effort that is actually sent. Under an eval `ceiling` that allows
 * Sol high ({@link topReasoningEffort}), a Sol agent above medium records high.
 */
export function withRunEffort(
  providerId: string,
  modelId: string,
  options: ProviderOptions,
  agentEffort: EffortId | undefined,
  ceiling?: EffortCeiling
): ProviderOptions {
  const top = topReasoningEffort(providerId, modelId, ceiling);
  return withinProductOptions(runEffortAsked(providerId, modelId, options, agentEffort, top), top);
}

/** {@link withRunEffort} before the ceiling: the effort the run asks for. */
function runEffortAsked(
  providerId: string,
  modelId: string,
  options: ProviderOptions,
  agentEffort: EffortId | undefined,
  top: 'medium' | 'high'
): ProviderOptions {
  if (agentEffort === undefined) return withRouteDefaultEffort(providerId, modelId, options);
  if (
    defaultEffortFor(providerId, modelId) === undefined ||
    ('reasoningEffort' in options && options.reasoningEffort)
  )
    return options;
  // An agent above medium runs at high only where the ceiling allows it (CL-1975).
  const high = top === 'high' && productEffort(agentEffort) !== agentEffort;
  return { ...options, reasoningEffort: high ? 'high' : productReasoningEffort(agentEffort) };
}

/** Only the GPT-6 Sol Bedrock route accepts this model-specific option. */
export const bedrockSolProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    reasoningEffort: z.enum(BEDROCK_SOL_REASONING_EFFORTS).optional(),
  })
  .strict();

/** Claude Opus 5.5 on Bedrock: effort only, never 'none' (thinking can't be disabled). */
export const bedrockAnthropicEffortProviderOptionsSchema = commonProviderOptionsSchema
  .extend({
    reasoningEffort: z.enum(BEDROCK_ANTHROPIC_REASONING_EFFORTS).optional(),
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
    bedrockSolProviderOptionsSchema,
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

const managedProviderOptionsSchema = z
  .object({
    maxOutputTokens: z.number().int().positive().max(16_384).optional(),
    reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  })
  .strict();

const providerOptionProfile = (providerId: RuntimeProviderId, modelId: string) => {
  if (providerId === 'bedrock' && isBedrockSolEffortModel(modelId))
    return bedrockSolProviderOptionsSchema;
  if (providerId === 'bedrock' && isBedrockAdaptiveEffortModel(modelId))
    return bedrockAnthropicEffortProviderOptionsSchema;
  if (providerId === 'worksmith-managed') return managedProviderOptionsSchema;
  if (providerId === 'anthropic') return anthropicProviderOptionsSchema;
  // Both OpenAI seats take the same option profile: the Responses API reads the
  // same `reasoningEffort`/`parallelToolCalls` controls the metered endpoint does.
  if (providerId === 'openai' || providerId === 'openai-chatgpt') {
    return openAIProviderOptionsSchema;
  }
  if (providerId === 'gemini') return googleProviderOptionsSchema;
  if (providerId === 'llamacpp' || providerId === 'lmstudio' || providerId === 'ollama') {
    return localProviderOptionsSchema;
  }
  return commonProviderOptionsSchema;
};

const addProviderOptionIssues = (
  providerId: RuntimeProviderId,
  modelId: string,
  options: ProviderOptions,
  context: z.RefinementCtx
): void => {
  const result = providerOptionProfile(providerId, modelId).safeParse(options);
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
  .superRefine(({ options, providerId, modelId }, context) => {
    addProviderOptionIssues(providerId, modelId, options, context);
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
 * A runtime run/agent identity stamped onto the descriptor (W3 §D12). Reuses the
 * descriptor's own safe-id shape rather than importing the runtime limits
 * schema, keeping this module free of a cross-module dependency.
 */
const descriptorRunScopeIdSchema = z
  .string()
  .min(1)
  .max(RUNTIME_LIMITS.idCharacters)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, 'Invalid run-scope ID');

/**
 * Trusted, serializable execution descriptor. The utility stamps keyReference
 * after parsing the renderer's ProviderSelection. Keyless providers still use
 * an app-generated no-credential handle so the trusted shape stays uniform.
 *
 * W3 (§D12) adds `runId`/`agentId` so a per-dispatch lease scope can be derived
 * from the descriptor (replacing the placeholder marker). They are OPTIONAL at
 * parse for back-compat: a persisted W2 descriptor written before this field
 * existed must still parse (ADDENDUM #4). The trusted stamping path in
 * `production-admission.ts` always supplies them — treat them as required there.
 */
/** Managed authority is scoped account identity, never a provider credential handle. */
export const managedDispatchScopeSchema = z
  .object({
    profileId: descriptorRunScopeIdSchema,
    accountId: descriptorRunScopeIdSchema,
    fastModelId: runtimeModelIdSchema,
  })
  .strict();
export type ManagedDispatchScope = z.infer<typeof managedDispatchScopeSchema>;

const descriptorShape = {
  modelId: runtimeModelIdSchema,
  options: providerOptionsSchema,
  runId: descriptorRunScopeIdSchema.optional(),
  agentId: descriptorRunScopeIdSchema.optional(),
};
export const providerDescriptorSchema = z
  .union([
    z
      .object({
        ...descriptorShape,
        providerId: personalRuntimeProviderIdSchema,
        keyReference: providerKeyReferenceSchema,
      })
      .strict(),
    z
      .object({
        ...descriptorShape,
        providerId: z.literal('worksmith-managed'),
        keyReference: z.null(),
        managedScope: managedDispatchScopeSchema,
      })
      .strict(),
  ])
  .superRefine(({ options, providerId, modelId }, context) => {
    addProviderOptionIssues(providerId, modelId, options, context);
  });
export type ProviderDescriptor = z.infer<typeof providerDescriptorSchema>;
export type PersonalProviderDescriptor = Exclude<
  ProviderDescriptor,
  { providerId: 'worksmith-managed' }
>;
