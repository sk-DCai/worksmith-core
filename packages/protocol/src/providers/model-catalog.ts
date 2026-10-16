import { z } from 'zod';
import { effortIdSchema, reasoningControlSchema } from '../runtime/effort-capability.js';
import {
  PRODUCT_EFFORTS,
  runtimeModelIdSchema,
  runtimeProviderIdSchema,
} from '../runtime/provider-descriptor.js';
import { MANAGED_MODEL_OFFERS } from './managed-offers.js';

/**
 * Static curated model catalog (W2). This is the single source that feeds BOTH
 * the renderer model picker AND capabilitiesByModelId in the routing policy, so
 * the two never diverge (a mismatch would make the picker offer a model that
 * routing throws on, or silently reroutes).
 *
 * models.dev integration is DEFERRED; keeping the catalog static keeps W2
 * offline-safe. Every providerId here is a member of RUNTIME_PROVIDER_IDS
 * (asserted at test time), and provider ids follow the runtime vocabulary —
 * note 'gemini' (never 'google').
 */

/**
 * One curated model. `image`/`file`/`audio` are the capability booleans that
 * feed capabilitiesByModelId. `reasoningControl` selects the per-family effort
 * mapping (see runtime/effort-capability.ts) and `allowedEfforts` is the subset
 * of the 5-level effort vocabulary the picker may show for this model — the
 * picker must not offer an effort absent from this list.
 *
 * `maxOutputTokens` is the per-generation output ceiling the runtime sends to
 * the provider. It is a CAP, not a reservation: a short answer bills short. It
 * exists per model because the safe ceiling differs by an order of magnitude
 * across the catalog (a 128K-output frontier model vs a 32K-context local one),
 * and because exceeding a model's own limit is a provider-side 400 while
 * undershooting truncates a long answer mid-step.
 */
export const modelCatalogEntrySchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    displayName: z.string().min(1).max(128),
    contextLimit: z.number().int().positive().max(100_000_000).optional(),
    maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
    reasoningControl: reasoningControlSchema,
    allowedEfforts: z.array(effortIdSchema).readonly(),
    image: z.boolean(),
    file: z.boolean(),
    audio: z.boolean(),
    /** Explicitly unpriced routes must never borrow another provider’s rate. */
    pricingStatus: z.literal('price-unconfirmed').optional(),
    /**
     * `false` for a model that answers a forced tool choice (`any`/`tool`) with a
     * 400, such as Claude Opus 5.5. Absent means forcing is supported.
     */
    forcedToolChoice: z.literal(false).optional(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (
      entry.contextLimit !== undefined &&
      entry.maxOutputTokens !== undefined &&
      entry.maxOutputTokens > entry.contextLimit
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxOutputTokens'],
        message: 'maxOutputTokens must not exceed the model context limit',
      });
    }
    if (entry.reasoningControl === 'none') {
      if (entry.allowedEfforts.length > 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allowedEfforts'],
          message: 'Models with no reasoning control must not allow any effort',
        });
      }
      return;
    }
    if (entry.allowedEfforts.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowedEfforts'],
        message: 'Models with a reasoning control must allow at least one effort',
      });
    }
    const unique = new Set(entry.allowedEfforts);
    if (unique.size !== entry.allowedEfforts.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowedEfforts'],
        message: 'allowedEfforts must not contain duplicates',
      });
    }
  });
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

export const modelCatalogSchema = z.array(modelCatalogEntrySchema).readonly();

// Every row with a reasoning control offers PRODUCT_EFFORTS, light and medium (Saad:
// low or medium, never high; EFFORT-CEILING-2). The families accept more, and the
// mapping in effort-capability.ts still carries every level for what older builds
// saved. The managed row offers them too (MANAGED-MODEL-1).

const modelCatalogData = [
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-1',
    displayName: 'Claude Opus 4.1',
    contextLimit: 200_000,
    maxOutputTokens: 32_000,
    reasoningControl: 'anthropic-budget',
    allowedEfforts: PRODUCT_EFFORTS,
    image: true,
    file: true,
    audio: false,
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    contextLimit: 200_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'anthropic-budget',
    allowedEfforts: PRODUCT_EFFORTS,
    image: true,
    file: true,
    audio: false,
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    contextLimit: 200_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: true,
    audio: false,
  },
  {
    // AWS Bedrock hosts other vendors' models behind ONE runtime provider id, so
    // its option profile is per-PROVIDER while its models come from several
    // families. providerOptionProfile('bedrock') resolves to the common schema,
    // which carries NO reasoning field — the same tradeoff OpenRouter documents
    // below. Declaring 'anthropic-budget' here would make every effort selection
    // rejected in admission even though the underlying model supports one, so
    // the control is 'none' and effort is simply not threaded for Bedrock. A
    // per-model profile (rather than per-provider) is what would unlock it.
    providerId: 'bedrock',
    modelId: 'us.anthropic.claude-opus-5',
    // Host-suffixed per the catalog convention ('Llama 3.1 (Ollama)', 'GPT-5
    // (OpenRouter)'). Load-bearing here: the agent Configure "Main" select is a
    // FLAT list rendering displayName alone, with no provider group header, so
    // an unsuffixed 'Claude Opus 5' would be indistinguishable from a native
    // Anthropic entry of the same name.
    displayName: 'Claude Opus 5 (Bedrock)',
    contextLimit: 200_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: true,
    audio: false,
  },
  {
    // M-1 (Saad, 2026-09-28): the default model on a person's own Bedrock key.
    // The GLOBAL inference profile: the US profile answered 503 on every call
    // when probed, and global carries no regional premium. Known trade-off:
    // global routing may serve a request from any AWS region, so there is no
    // US-only data residency. Effort is its only reasoning control (thinking is
    // always adaptive), and it rejects a forced tool choice.
    providerId: 'bedrock',
    modelId: 'global.anthropic.claude-opus-5-5',
    displayName: 'Claude Opus 5.5 (Bedrock)',
    contextLimit: 1_000_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'bedrock-anthropic-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: true,
    file: true,
    audio: false,
    forcedToolChoice: false,
  },
  {
    // GPT-6.1 Sol on Bedrock (Saad, 2026-10-06): Mantle serves this row as
    // openai.gpt-6.1-sol (bedrock-routes.ts). The id keeps the GPT-6 Sol name it was
    // stored under, so every saved agent, pin and run record still resolves.
    // AWS Sol pricing remains unconfirmed after checking its published pages on
    // 2026-09-24. Never substitute OpenRouter's rate for Bedrock.
    providerId: 'bedrock',
    modelId: 'us.openai.gpt-6-sol',
    displayName: 'GPT-6.1 Sol (Bedrock)',
    contextLimit: 1_050_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'bedrock-openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: true,
    file: false,
    audio: false,
    pricingStatus: 'price-unconfirmed',
  },
  {
    // The separately served open-weight OpenAI family.
    providerId: 'bedrock',
    modelId: 'openai.gpt-oss-120b-1:0',
    displayName: 'GPT-OSS 120B (Bedrock)',
    contextLimit: 128_000,
    maxOutputTokens: 32_768,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: false,
    file: false,
    audio: false,
  },
  {
    // Keyless local provider. Ollama serves an OpenAI-compatible surface but
    // most local models expose no server-side reasoning control.
    providerId: 'ollama',
    modelId: 'llama3.1',
    displayName: 'Llama 3.1 (Ollama)',
    contextLimit: 128_000,
    maxOutputTokens: 16_384,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'ollama',
    modelId: 'qwen2.5-coder',
    displayName: 'Qwen2.5 Coder (Ollama)',
    contextLimit: 32_768,
    maxOutputTokens: 8_192,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: false,
    file: false,
    audio: false,
  },
  {
    /**
     * THE CHATGPT-SUBSCRIPTION SEAT (D-52; models re-read for R18a, D-10).
     * Suffixed per the catalog convention for the same reason the Bedrock
     * entries are: the agent Configure "Main" select is a flat list of
     * `displayName`, and an unsuffixed "GPT-5.6 Sol" would be indistinguishable
     * from a metered entry of the same name — which is exactly the distinction
     * that decides whether a run spends money or plan quota.
     *
     * THESE ARE THE SLUGS THE CODEX OAUTH BACKEND ACCEPTS, per Hermes's curated
     * `DEFAULT_CODEX_MODELS` (head 98f758ae): the L3b pair `gpt-5.1-codex` /
     * `gpt-5.1-codex-mini` answers HTTP 400 there now. The order and ids are
     * mirrored by `CHATGPT_SEED_MODELS` in `@worksmith/inference` (a test
     * asserts the two agree), and main merges the plan's LIVE catalogue over
     * these rows before the picker sees them: a row the plan cannot run is
     * dropped, and a live context window replaces `contextLimit`. The 272K
     * windows are the vendor's advertised figures; Spark is 128K.
     *
     * Hermes's live-verified table has every family taking light to extra-high
     * and gpt-5.6 `max` (our `ultra`) too; the product offers light and medium.
     *
     * `image: false` ON EVERY ROW, for two reasons. The seat's multimodal leg
     * has never been proven live (R18b owns that; flip the flag when it is).
     * And `gpt-5.6-sol` is ALSO the managed catalogue's public model name, and
     * routing's capability map is keyed by model id alone — so the two rows
     * that share the id must declare the same flags, or whichever is parsed
     * last silently wins for both (the catalogue test guards this).
     */
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-terra',
    displayName: 'GPT-5.6 Terra (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-luna',
    displayName: 'GPT-5.6 Luna (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.5',
    displayName: 'GPT-5.5 (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.4',
    displayName: 'GPT-5.4 (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 mini (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.3-codex',
    displayName: 'GPT-5.3 Codex (ChatGPT)',
    contextLimit: 272_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.3-codex-spark',
    displayName: 'GPT-5.3 Codex Spark (ChatGPT)',
    contextLimit: 128_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
  {
    // OpenRouter fronts many upstreams, but the LOCKED providerSelectionSchema
    // maps 'openrouter' to commonProviderOptionsSchema, which carries NO
    // reasoning field (only anthropic/openai/gemini/local schemas do). An
    // OpenAI-family upstream reached through OpenRouter therefore cannot surface
    // a server-side reasoning-effort control at this boundary — declaring one
    // ('openai-effort') would make every effort selection rejected in admission.
    // So this entry declares reasoningControl 'none': the model is still
    // selectable, its effort is simply not threaded. See W2-CAT-18.
    providerId: 'openrouter',
    modelId: 'openai/gpt-5',
    displayName: 'GPT-5 (OpenRouter)',
    contextLimit: 400_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: false,
    audio: false,
  },
  {
    // Generic base-URL note: an OpenAI-compatible endpoint reached through a
    // trusted-side stored base URL. Kept keyless/local-shaped here; the concrete
    // endpoint is a connection attribute resolved in admission, never a picker
    // field. This entry documents that path in the single-source catalog.
    providerId: 'openrouter',
    modelId: 'anthropic/claude-sonnet-4.5',
    displayName: 'Claude Sonnet 4.5 (OpenRouter)',
    contextLimit: 200_000,
    maxOutputTokens: 64_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: false,
    audio: false,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-6-sol',
    displayName: 'GPT-6 Sol (OpenRouter)',
    contextLimit: 1_050_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: false,
    audio: false,
  },
  {
    // Same OpenRouter stance as the rows above (control 'none', W2-CAT-18). The
    // 128 000 ceiling is this upstream's own max_completion_tokens rather than
    // the 64 000 the older rows carry; `file` stays false because it records
    // what the app wires for OpenRouter, not what the upstream would accept.
    providerId: 'openrouter',
    modelId: 'openai/gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol (OpenRouter)',
    contextLimit: 1_050_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: false,
    audio: false,
  },
  {
    // Host-suffixed for the reason the Bedrock row above is: the same family is
    // catalogued twice, and the flat Configure "Main" select renders
    // `displayName` alone with no provider group header to tell them apart.
    providerId: 'openrouter',
    modelId: 'anthropic/claude-opus-5',
    displayName: 'Claude Opus 5 (OpenRouter)',
    contextLimit: 1_000_000,
    maxOutputTokens: 128_000,
    reasoningControl: 'none',
    allowedEfforts: [],
    image: true,
    file: false,
    audio: false,
  },
  {
    providerId: 'worksmith-managed',
    // A stable public name, separate from the route: Worksmith owns it, and the
    // managed service maps it to GPT-6.1 Sol without exposing that provider ID
    // (MANAGED-MODEL-1). The ChatGPT seat row of the same id keeps its own name.
    modelId: 'gpt-5.6-sol',
    displayName: 'GPT-6.1 Sol',
    contextLimit: 1_000_000,
    maxOutputTokens: 4096,
    reasoningControl: 'openai-effort',
    allowedEfforts: PRODUCT_EFFORTS,
    image: false,
    file: false,
    audio: false,
  },
] as const;

/** The model ids of the catalogue's Bedrock rows: the keys `BEDROCK_ROUTES` must cover. */
export type BedrockCatalogModelId = Extract<
  (typeof modelCatalogData)[number],
  { readonly providerId: 'bedrock' }
>['modelId'];

/** Frozen curated catalog. Parsed once so a malformed entry fails at load. */
export const MODEL_CATALOG: readonly ModelCatalogEntry[] = Object.freeze(
  modelCatalogSchema
    .parse([
      ...modelCatalogData,
      ...MANAGED_MODEL_OFFERS.filter((row) => row.kind === 'chat').map((row) => ({
        providerId: 'worksmith-managed',
        modelId: row.id,
        displayName: row.name,
        contextLimit: row.contextWindow,
        maxOutputTokens: Math.min(4096, row.maxOutputTokens),
        reasoningControl: row.reasoning ? 'openai-effort' : 'none',
        allowedEfforts: row.reasoning ? PRODUCT_EFFORTS : [],
        image: false,
        file: false,
        audio: false,
      })),
    ])
    .map((entry) =>
      Object.freeze({
        ...entry,
        allowedEfforts: Object.freeze([...entry.allowedEfforts]),
      })
    )
);

/**
 * True when the curated catalog offers at least one model for this provider.
 *
 * The catalog is the ONLY source of cloud model choices — the composer's picker
 * filters exactly this list — so a provider absent from it can be connected
 * with a real key and still never offer a single model to select (E2E fleet,
 * F-20: DeepSeek and Groq both reported "Connected" and then nothing, forever).
 *
 * The rule lives here, beside the data that decides it, rather than as a list
 * of provider ids in a renderer: such a list is wrong the moment a catalog row
 * is added or removed, and the surface would keep its stale claim.
 */
export function catalogHasProvider(providerId: string): boolean {
  return MODEL_CATALOG.some((entry) => entry.providerId === providerId);
}

/**
 * Routes taken out of the catalogue because they only ever ran at an effort the
 * product never uses (MODEL-NO-HIGH-1, CL-1740): GPT-5.6 Sol on Bedrock sent
 * 'high' whatever the run asked for. Without a row nothing can select, pin or
 * admit it. The transport refuses it by name as well, because a run in flight
 * at upgrade, or one resumed after a crash, reaches it without admission.
 */
export function isRetiredRoute(model: {
  readonly providerId: string;
  readonly modelId: string;
}): boolean {
  return model.providerId === 'bedrock' && model.modelId === 'us.openai.gpt-5.6-sol';
}

/**
 * Whether a provider/model pair accepts a forced tool choice. Unknown models
 * are assumed to, as every model did before Claude Opus 5.5 (M-1).
 */
export function supportsForcedToolChoice(model: {
  readonly providerId: string;
  readonly modelId: string;
}): boolean {
  return !MODEL_CATALOG.some(
    (entry) =>
      entry.providerId === model.providerId &&
      entry.modelId === model.modelId &&
      entry.forcedToolChoice === false
  );
}
