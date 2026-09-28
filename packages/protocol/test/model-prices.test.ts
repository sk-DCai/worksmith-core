import { describe, expect, it } from 'vitest';

import {
  MODEL_CATALOG,
  MODEL_PRICE_MAX_AGE_DAYS,
  MODEL_PRICES,
  MODEL_PRICES_AS_OF,
  modelPrice,
  modelPriceMicrocents,
  modelPricesExpireOn,
  PROVIDER_REGISTRY,
  vendorListPrice,
} from '../src/index.js';

const MICROCENTS_PER_USD = 100_000_000;

it('keeps GPT-6 Sol Bedrock unpriced and records the OpenRouter cache-read rate', () => {
  expect(modelPrice('bedrock', 'us.openai.gpt-6-sol')).toBeUndefined();
  expect(modelPrice('openrouter', 'openai/gpt-6-sol')?.cacheReadMicrocentsPerMillionTokens).toBe(
    20_000_000
  );
});

it('applies the GPT-6 Sol long-context rate to all tokens only above 272K', () => {
  const price = modelPrice('openrouter', 'openai/gpt-6-sol');
  expect(price).toBeDefined();
  if (!price) throw new Error('missing Sol price');
  expect(modelPriceMicrocents(price, { inputTokens: 272_000, outputTokens: 100 })).toBe(54_500_000);
  expect(modelPriceMicrocents(price, { inputTokens: 272_001, outputTokens: 100 })).toBe(
    108_950_400
  );
});

describe('model price table', () => {
  it.each([
    ['claude-opus-4-1', 1.5, 18.75],
    ['claude-sonnet-4-5', 0.3, 3.75],
    ['claude-haiku-4-5', 0.1, 1.25],
  ])('records Anthropic %s cache read and 5-minute write rates', (modelId, read, write) => {
    const price = modelPrice('anthropic', modelId);
    expect(price?.cacheReadMicrocentsPerMillionTokens).toBe(read * MICROCENTS_PER_USD);
    expect(price?.cacheWriteMicrocentsPerMillionTokens).toBe(write * MICROCENTS_PER_USD);
  });
  it.each([
    ['claude-opus-4-1', 30],
    ['claude-sonnet-4-5', 6],
    ['claude-haiku-4-5', 2],
  ])('records Anthropic %s one-hour write rates separately', (modelId, write) => {
    expect(modelPrice('anthropic', modelId)?.cacheWrite1hMicrocentsPerMillionTokens).toBe(
      write * MICROCENTS_PER_USD
    );
  });

  it('dates itself and expires, so a stale table announces itself', () => {
    expect(MODEL_PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(MODEL_PRICE_MAX_AGE_DAYS).toBeGreaterThan(0);
    const expiry = Date.parse(`${modelPricesExpireOn()}T00:00:00.000Z`);
    const asOf = Date.parse(`${MODEL_PRICES_AS_OF}T00:00:00.000Z`);
    expect(expiry - asOf).toBe(MODEL_PRICE_MAX_AGE_DAYS * 86_400_000);
  });

  it('has not gone stale — re-verify every rate against its source and bump the date', () => {
    expect(Date.now()).toBeLessThan(Date.parse(`${modelPricesExpireOn()}T00:00:00.000Z`));
  });

  it('carries a source for every row and prices only real catalog entries', () => {
    expect(MODEL_PRICES.length).toBeGreaterThan(0);
    const providerIds = new Set(PROVIDER_REGISTRY.map((provider) => provider.id));
    const catalogKeys = new Set(
      MODEL_CATALOG.map((entry) => `${entry.providerId} ${entry.modelId}`)
    );
    for (const price of MODEL_PRICES) {
      expect(providerIds).toContain(price.providerId);
      expect(catalogKeys).toContain(`${price.providerId} ${price.modelId}`);
      expect(price.source).toMatch(/^https:\/\//u);
      expect(Number.isSafeInteger(price.inputMicrocentsPerMillionTokens)).toBe(true);
      expect(Number.isSafeInteger(price.outputMicrocentsPerMillionTokens)).toBe(true);
    }
  });

  // M-1: Opus 5.5 is reached only through Bedrock, whose rate is unconfirmed, so its
  // Anthropic list rate is an estimate kept out of the catalogue price table.
  it('keeps the Opus 5.5 list rate as a vendor estimate, not a catalogue route price', () => {
    expect(vendorListPrice('anthropic/claude-opus-5-5')).toMatchObject({
      inputMicrocentsPerMillionTokens: 400_000_000,
      outputMicrocentsPerMillionTokens: 2_000_000_000,
      cacheReadMicrocentsPerMillionTokens: 20_000_000,
      cacheWriteMicrocentsPerMillionTokens: 500_000_000,
    });
    expect(modelPrice('anthropic', 'claude-opus-5-5')).toBeUndefined();
    expect(modelPrice('bedrock', 'global.anthropic.claude-opus-5-5')).toBeUndefined();
  });

  it('records no duplicate provider/model rows', () => {
    const keys = MODEL_PRICES.map((price) => `${price.providerId} ${price.modelId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('prices exactly the models whose rate is sourced, and no others', () => {
    const priced = MODEL_PRICES.map((price) => `${price.providerId}/${price.modelId}`).sort();
    expect(priced).toEqual([
      'anthropic/claude-haiku-4-5',
      'anthropic/claude-opus-4-1',
      'anthropic/claude-sonnet-4-5',
      // A subscription seat is a flat fee, so its "rate" is a DECLARED zero
      // (D-52) — an absence would mean "we cannot price this", which the ledger
      // reads as a refusal rather than as free.
      'openai-chatgpt/gpt-5.3-codex',
      'openai-chatgpt/gpt-5.3-codex-spark',
      'openai-chatgpt/gpt-5.4',
      'openai-chatgpt/gpt-5.4-mini',
      'openai-chatgpt/gpt-5.5',
      'openai-chatgpt/gpt-5.6-luna',
      'openai-chatgpt/gpt-5.6-sol',
      'openai-chatgpt/gpt-5.6-terra',
      'openrouter/anthropic/claude-opus-5',
      'openrouter/anthropic/claude-sonnet-4.5',
      'openrouter/openai/gpt-5',
      'openrouter/openai/gpt-5.6-sol',
      'openrouter/openai/gpt-6-sol',
    ]);
  });

  it('prices the ChatGPT-subscription models at a declared zero, not at an absence', () => {
    const seatModelIds = MODEL_CATALOG.filter((entry) => entry.providerId === 'openai-chatgpt').map(
      (entry) => entry.modelId
    );
    expect(seatModelIds).toHaveLength(8);
    for (const modelId of seatModelIds) {
      const price = modelPrice('openai-chatgpt', modelId);
      expect(price?.inputMicrocentsPerMillionTokens).toBe(0);
      expect(price?.outputMicrocentsPerMillionTokens).toBe(0);
    }
  });

  it.each([
    ['anthropic', 'claude-opus-4-1', 15, 75],
    ['anthropic', 'claude-sonnet-4-5', 3, 15],
    ['anthropic', 'claude-haiku-4-5', 1, 5],
    ['openrouter', 'openai/gpt-5', 1.25, 10],
    ['openrouter', 'anthropic/claude-sonnet-4.5', 3, 15],
    // OpenRouter's own published rate, which is what it bills. Deliberately
    // NOT OpenAI's $4/$20 list for the same model — see the divergence noted
    // on the openrouter block in `model-prices.ts`.
    ['openrouter', 'openai/gpt-5.6-sol', 2, 10],
    ['openrouter', 'openai/gpt-6-sol', 2, 10],
    ['openrouter', 'anthropic/claude-opus-5', 5, 25],
  ])('prices %s/%s at $%s in / $%s out per million tokens', (providerId, modelId, input, output) => {
    const price = modelPrice(providerId, modelId);
    expect(price).toBeDefined();
    expect(price?.inputMicrocentsPerMillionTokens).toBe(input * MICROCENTS_PER_USD);
    expect(price?.outputMicrocentsPerMillionTokens).toBe(output * MICROCENTS_PER_USD);
  });

  it.each([
    ['bedrock', 'us.anthropic.claude-opus-5'],
    ['bedrock', 'openai.gpt-oss-120b-1:0'],
    ['ollama', 'llama3.1'],
    ['ollama', 'qwen2.5-coder'],
    ['deepseek', 'anything'],
    ['groq', 'anything'],
    ['anthropic', 'claude-not-a-real-model'],
  ])('leaves %s/%s unpriced rather than guessing', (providerId, modelId) => {
    expect(modelPrice(providerId, modelId)).toBeUndefined();
  });
});

describe('modelPriceMicrocents', () => {
  const haiku = {
    inputMicrocentsPerMillionTokens: 100_000_000,
    outputMicrocentsPerMillionTokens: 500_000_000,
  };

  it('bills recorded tokens at the sourced rate', () => {
    // 1M in at $1 + 1M out at $5 = $6.00 = 600,000,000 microcents.
    expect(modelPriceMicrocents(haiku, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(
      600_000_000
    );
  });

  it('returns null when either token count is missing, rather than treating it as zero', () => {
    expect(modelPriceMicrocents(haiku, { inputTokens: null, outputTokens: 10 })).toBeNull();
    expect(modelPriceMicrocents(haiku, { inputTokens: 10, outputTokens: null })).toBeNull();
    expect(modelPriceMicrocents(haiku, { inputTokens: null, outputTokens: null })).toBeNull();
  });

  it('returns an exact zero for a zero-token call', () => {
    expect(modelPriceMicrocents(haiku, { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it('rounds half up to a whole microcent', () => {
    // 1 token at $5/MTok output = 500 microcents exactly; 1 input token = 100.
    expect(modelPriceMicrocents(haiku, { inputTokens: 1, outputTokens: 1 })).toBe(600);
    const odd = { inputMicrocentsPerMillionTokens: 1, outputMicrocentsPerMillionTokens: 0 };
    // 500_000 tokens * 1 / 1_000_000 = 0.5 -> rounds half up to 1.
    expect(modelPriceMicrocents(odd, { inputTokens: 500_000, outputTokens: 0 })).toBe(1);
    // 499_999 tokens -> 0.499999 -> rounds down to 0.
    expect(modelPriceMicrocents(odd, { inputTokens: 499_999, outputTokens: 0 })).toBe(0);
  });

  it('stays exact across a token count where float arithmetic would drift', () => {
    // 9,007,199,254,741 tokens * 7.5e9 microcents/MTok overflows IEEE-754 exact
    // integers by three orders of magnitude; the arithmetic must be integral.
    const opus = {
      inputMicrocentsPerMillionTokens: 1_500_000_000,
      outputMicrocentsPerMillionTokens: 7_500_000_000,
    };
    // 10,000,000 output tokens at $75/MTok = $750.00 = 75,000,000,000 microcents.
    expect(modelPriceMicrocents(opus, { inputTokens: 0, outputTokens: 10_000_000 })).toBe(
      75_000_000_000
    );
    // A count whose float product would lose the low digits entirely.
    const huge = modelPriceMicrocents(opus, { inputTokens: 1_234_567_891, outputTokens: 0 });
    expect(huge).toBe(1_851_851_836_500);
    expect(Number.isSafeInteger(huge)).toBe(true);
  });

  it('refuses to report a cost it cannot represent as a safe integer', () => {
    const absurd = {
      inputMicrocentsPerMillionTokens: 9_007_199_254_740_991,
      outputMicrocentsPerMillionTokens: 0,
    };
    expect(
      modelPriceMicrocents(absurd, { inputTokens: 9_007_199_254_740_991, outputTokens: 0 })
    ).toBeNull();
  });
});
