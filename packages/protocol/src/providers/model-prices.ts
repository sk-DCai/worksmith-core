import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/common.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';

/**
 * What a model costs, in the only unit the durable column understands.
 *
 * Prices are quoted by every vendor in dollars per million tokens, which is a
 * decimal figure ($1.25/MTok). Storing that as a float and multiplying it by a
 * token count is how money surfaces acquire drift, so each rate is written here
 * already converted to MICROCENTS per million tokens — $1 = 100c = 100,000,000
 * microcents — and the arithmetic downstream never leaves the integers.
 *
 * `source` is the page the figure was read off. It is not decoration: the next
 * person to touch a rate has to be able to re-check it, and a rate whose origin
 * nobody can name is indistinguishable from one somebody invented.
 */
export const modelPriceSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    inputMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema,
    outputMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema,
    cacheReadMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
    cacheWriteMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
    cacheWrite1hMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
    longContext: z
      .object({
        aboveInputTokens: nonnegativeSafeIntegerSchema,
        inputMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema,
        outputMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema,
        cacheReadMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
        cacheWriteMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
        cacheWrite1hMicrocentsPerMillionTokens: nonnegativeSafeIntegerSchema.optional(),
      })
      .strict()
      .optional(),
    source: z.string().url(),
  })
  .strict();
export type ModelPrice = z.infer<typeof modelPriceSchema>;

/** The two rates {@link modelPriceMicrocents} needs, without the provenance. */
export interface ModelPriceRates {
  readonly inputMicrocentsPerMillionTokens: number;
  readonly outputMicrocentsPerMillionTokens: number;
  readonly longContext?: ModelPrice['longContext'];
}

/** $1.00, in microcents. Every rate below is a whole number of these. */
const USD = 100_000_000;

/**
 * The date every rate below was last read off its source, and the window after
 * which the table must be re-checked.
 *
 * A hardcoded price table is a claim about the world that decays without saying
 * so, and on a money surface that silence is its own defect: a table nobody has
 * re-read in a year will keep producing confident wrong numbers forever. Two
 * things prevent that. The date is surfaced in the UI next to the figures, so a
 * reader can weigh them. And `model-prices.test.ts` fails the build once the
 * window lapses — the table stops the release rather than quietly misreporting.
 *
 * When re-verifying: open each `source`, confirm every rate, then bump this
 * date. Bumping the date without re-reading the sources defeats the whole
 * mechanism.
 *
 * It is therefore the OLDEST verification in the table, not the newest: a row
 * added or re-checked later leaves this date alone, because moving it would
 * assert a freshness the rows around it have not earned. The expiry that falls
 * out is early rather than late, which is the direction a staleness alarm is
 * allowed to be wrong in. (The `openrouter` rates were last read 2026-09-01,
 * after this date — see the block comment on those rows.)
 */
export const MODEL_PRICES_AS_OF = '2026-08-07';
export const MODEL_PRICE_MAX_AGE_DAYS = 180;

const ANTHROPIC_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing';
const OPENROUTER_SOURCE = 'https://openrouter.ai/api/v1/models';
/** The plan page, because the "rate" being sourced is "a flat fee, not per token". */
const CHATGPT_SUBSCRIPTION_SOURCE = 'https://openai.com/chatgpt/pricing/';

/**
 * Only the models whose per-token rate could actually be sourced.
 *
 * Deliberately absent, each for a reason rather than an oversight:
 *
 * - `bedrock` — AWS prices Bedrock per REGION, and Anthropic's own pricing page
 *   adds a 10% premium for regional over global endpoints. The same model id
 *   therefore has several true rates, and `runtime_usage_events` records neither
 *   the region nor the endpoint type, so there is nothing here to select one by.
 *   Picking a region's number would be a fabricated precision.
 * - `ollama` and every other keyless local provider — nothing is billed, so
 *   there is nothing to price. Those rows are settled `free` with an explicit
 *   zero before pricing is ever consulted (see `usageEventBilling`).
 * - `deepseek` and `groq` — the provider connects but offers no catalog model,
 *   so no run can produce a usage row under one.
 *
 * A model absent from this table produces a NULL cost, never a zero. "We do not
 * know" and "it was free" are different claims and the column keeps them apart.
 */
const modelPriceData = [
  {
    // Retired on the first-party Claude API as of 2026-08-05 (still served on
    // Bedrock and Google Cloud), but the catalog still offers it under the
    // `anthropic` provider. The rate is published and unambiguous, so a run that
    // did happen under this id is priced correctly rather than left blank.
    providerId: 'anthropic',
    modelId: 'claude-opus-4-1',
    inputMicrocentsPerMillionTokens: 15 * USD,
    outputMicrocentsPerMillionTokens: 75 * USD,
    cacheReadMicrocentsPerMillionTokens: 1.5 * USD,
    cacheWriteMicrocentsPerMillionTokens: 18.75 * USD,
    cacheWrite1hMicrocentsPerMillionTokens: 30 * USD,
    source: ANTHROPIC_SOURCE,
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    inputMicrocentsPerMillionTokens: 3 * USD,
    outputMicrocentsPerMillionTokens: 15 * USD,
    cacheReadMicrocentsPerMillionTokens: 0.3 * USD,
    cacheWriteMicrocentsPerMillionTokens: 3.75 * USD,
    cacheWrite1hMicrocentsPerMillionTokens: 6 * USD,
    source: ANTHROPIC_SOURCE,
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5',
    inputMicrocentsPerMillionTokens: 1 * USD,
    outputMicrocentsPerMillionTokens: 5 * USD,
    cacheReadMicrocentsPerMillionTokens: 0.1 * USD,
    cacheWriteMicrocentsPerMillionTokens: 1.25 * USD,
    cacheWrite1hMicrocentsPerMillionTokens: 2 * USD,
    source: ANTHROPIC_SOURCE,
  },
  {
    /**
     * A CHATGPT-SUBSCRIPTION SEAT IS NOT BILLED PER TOKEN, so its rate is an
     * explicit ZERO rather than an absence (D-52).
     *
     * The file header's rule — absent means "we do not know", never "it was
     * free" — is what makes this an entry instead of an omission: we DO know.
     * The seat is a flat monthly fee; a call under it moves no money whatever
     * its token count, exactly as a local model's does. Its real constraint is
     * the plan's usage windows, which are carried as quota (see
     * `chatGptQuotaFromHeaders` in `@worksmith/inference`) and never as spend.
     *
     * Omitting these rows would not have meant "unpriced and honest": the spend
     * ledger's missing-price rule REFUSES a metered dispatch it cannot price, so
     * an absent row would have made every subscription run fail at the ledger
     * rather than report an unknown cost.
     */
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-sol',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-terra',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.6-luna',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.5',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.4',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.4-mini',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.3-codex',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    providerId: 'openai-chatgpt',
    modelId: 'gpt-5.3-codex-spark',
    inputMicrocentsPerMillionTokens: 0,
    outputMicrocentsPerMillionTokens: 0,
    source: CHATGPT_SUBSCRIPTION_SOURCE,
  },
  {
    /**
     * OPENROUTER IS THE BILLING PARTY FOR THESE ROWS, so its own published
     * figure is the rate — not the upstream vendor's. Each is
     * `pricing.prompt` / `pricing.completion` read off {@link OPENROUTER_SOURCE}
     * on 2026-09-01 (quoted there per TOKEN, so ×1e6 for the per-MTok figures
     * written here).
     *
     * Where the upstream vendor publishes the same number, that agreement is a
     * useful cross-check that the row is a pass-through and not a markup — it
     * holds for both `anthropic/*` rows against Anthropic's own list price. It
     * does NOT hold for `openai/gpt-5.6-sol`: OpenAI lists $4/$20 for it
     * (developers.openai.com/api/docs/pricing, read 2026-09-01) while
     * OpenRouter charges $2/$10. Recorded rather than reconciled, because the
     * invoice this table has to predict is OpenRouter's.
     *
     * KNOWN UNDER-REPORT ON LONG PROMPTS. Two of these four rows carry a
     * `pricing.overrides` tier that raises the rate past a prompt-token
     * threshold — `anthropic/claude-sonnet-4.5` to $6/$22.50 above 200K,
     * `openai/gpt-5.6-sol` to $4/$15 above 272K — and both models take a
     * 1M-token context, so the tier is reachable rather than theoretical. A
     * row here holds exactly one rate pair, so a call with a prompt over the
     * threshold is billed low. That is a floor, not a fabrication: it is
     * bounded, in the direction that never invents spend, and fixing it means
     * teaching the schema about tiers rather than editing a number.
     */
    providerId: 'openrouter',
    modelId: 'openai/gpt-5',
    inputMicrocentsPerMillionTokens: 125_000_000, // $1.25 / MTok
    outputMicrocentsPerMillionTokens: 10 * USD,
    source: OPENROUTER_SOURCE,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-sonnet-4.5',
    inputMicrocentsPerMillionTokens: 3 * USD,
    outputMicrocentsPerMillionTokens: 15 * USD,
    source: OPENROUTER_SOURCE,
  },
  {
    // OpenRouter's route-specific rate, verified 2026-09-24. Cache accounting
    // consumes the cache metadata in L2-2; aggregate pricing observes the tier.
    providerId: 'openrouter',
    modelId: 'openai/gpt-6-sol',
    inputMicrocentsPerMillionTokens: 2 * USD,
    outputMicrocentsPerMillionTokens: 10 * USD,
    cacheReadMicrocentsPerMillionTokens: 20_000_000,
    cacheWriteMicrocentsPerMillionTokens: 250_000_000,
    longContext: {
      aboveInputTokens: 272_000,
      inputMicrocentsPerMillionTokens: 4 * USD,
      outputMicrocentsPerMillionTokens: 15 * USD,
      cacheReadMicrocentsPerMillionTokens: 40_000_000,
      cacheWriteMicrocentsPerMillionTokens: 5 * USD,
    },
    source: OPENROUTER_SOURCE,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-5.6-sol',
    inputMicrocentsPerMillionTokens: 2 * USD,
    outputMicrocentsPerMillionTokens: 10 * USD,
    source: OPENROUTER_SOURCE,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-opus-5',
    inputMicrocentsPerMillionTokens: 5 * USD,
    outputMicrocentsPerMillionTokens: 25 * USD,
    source: OPENROUTER_SOURCE,
  },
] as const;

/**
 * Vendor LIST rates for models this app reaches only through a host whose own
 * rate is unconfirmed (M-1). They sit apart from {@link MODEL_PRICES}, which
 * prices only catalogue routes, and are read as a same-model list ESTIMATE:
 * a cost line priced from one reads as unconfirmed.
 *
 * Claude Opus 5.5: Anthropic's first-party list rate, read 2026-09-28. It is
 * NOT a confirmed Bedrock rate (see the `bedrock` note above).
 */
const vendorListPriceData = [
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5-5',
    inputMicrocentsPerMillionTokens: 4 * USD,
    outputMicrocentsPerMillionTokens: 20 * USD,
    cacheReadMicrocentsPerMillionTokens: 0.2 * USD,
    cacheWriteMicrocentsPerMillionTokens: 5 * USD,
    source: ANTHROPIC_SOURCE,
  },
] as const;

const VENDOR_LIST_PRICES: readonly ModelPrice[] = Object.freeze(
  z.array(modelPriceSchema).parse(vendorListPriceData)
);

/** A vendor list estimate by `vendor/model` id (e.g. `anthropic/claude-opus-5-5`). */
export function vendorListPrice(vendorModelId: string): ModelPrice | undefined {
  return VENDOR_LIST_PRICES.find(
    (price) => `${price.providerId}/${price.modelId}` === vendorModelId
  );
}

/** Frozen price table. Parsed once so a malformed rate fails at load. */
export const MODEL_PRICES: readonly ModelPrice[] = Object.freeze(
  z
    .array(modelPriceSchema)
    .parse(modelPriceData)
    .map((price) => Object.freeze(price))
);

/**
 * The composite lookup key, defined once so the table and the lookup cannot
 * drift apart.
 *
 * The separator is an ordinary space, and it has to stay one. Provider ids are
 * a closed enum and model ids are `^[A-Za-z0-9][A-Za-z0-9._:/+@-]*$`, so
 * neither can contain a space and the join is unambiguous. It was briefly a raw
 * NUL here, which is the `safe-tool-error.ts` mistake again: a terminal and most
 * editors render a NUL as whitespace, so it reads as a space while turning the
 * whole file binary to git, grep and diff — on the one file whose entire value
 * is that a human can re-check its numbers against a vendor page.
 */
function priceKey(providerId: string, modelId: string): string {
  return `${providerId} ${modelId}`;
}

const pricesByKey = new Map(
  MODEL_PRICES.map((price) => [priceKey(price.providerId, price.modelId), price])
);

/** The rate for one model, or undefined when we cannot honestly name one. */
export function modelPrice(providerId: string, modelId: string): ModelPrice | undefined {
  return pricesByKey.get(priceKey(providerId, modelId));
}

/** The date after which {@link MODEL_PRICES} must be re-verified, as `YYYY-MM-DD`. */
export function modelPricesExpireOn(): string {
  const asOf = Date.parse(`${MODEL_PRICES_AS_OF}T00:00:00.000Z`);
  const expiry = new Date(asOf + MODEL_PRICE_MAX_AGE_DAYS * 86_400_000);
  return expiry.toISOString().slice(0, 10);
}

/** Rates are quoted per million tokens; costs are owed per token. */
const TOKENS_PER_QUOTE = 1_000_000n;

/**
 * What the recorded tokens cost at the given rate, in whole microcents.
 *
 * Returns null rather than a number whenever the honest answer is "unknown":
 * either token count missing, a nonsensical count, or a product too large to
 * survive as a safe integer in the durable column. A caller must file a null as
 * a NULL cost — never as zero, which is a claim that the call was free.
 *
 * The multiply happens in BigInt because it genuinely overflows: ten million
 * output tokens at the top of the table is 7.5e16 scaled microcents, well past
 * the 9.0e15 ceiling where IEEE-754 stops counting in ones. Rounding is
 * half-up at the final division, so a fraction of a microcent never silently
 * disappears in one direction across many rows.
 */
export function modelPriceMicrocents(
  price: ModelPriceRates,
  tokens: { readonly inputTokens: number | null; readonly outputTokens: number | null }
): number | null {
  const { inputTokens, outputTokens } = tokens;
  if (inputTokens === null || outputTokens === null) return null;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return null;
  if (inputTokens < 0 || outputTokens < 0) return null;
  const rates =
    price.longContext && inputTokens > price.longContext.aboveInputTokens
      ? price.longContext
      : price;
  const scaled =
    BigInt(inputTokens) * BigInt(rates.inputMicrocentsPerMillionTokens) +
    BigInt(outputTokens) * BigInt(rates.outputMicrocentsPerMillionTokens);
  const microcents = (scaled + TOKENS_PER_QUOTE / 2n) / TOKENS_PER_QUOTE;
  return microcents > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(microcents);
}
