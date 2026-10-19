import { describe, expect, it } from 'vitest';
import {
  anthropicProviderOptionsSchema,
  defaultEffortFor,
  EFFORT_IDS,
  effortIdSchema,
  googleProviderOptionsSchema,
  isRetiredRoute,
  localModelIdCollidesWithCloudCatalog,
  MODEL_CATALOG,
  mapEffortToProviderOption,
  modelCatalogEntrySchema,
  modelCatalogSchema,
  openAIProviderOptionsSchema,
  PROVIDER_REGISTRY,
  providerSelectionSchema,
  RUNTIME_PROVIDER_IDS,
  reasoningControlSchema,
} from '../src/index.js';

const providerIds = new Set<string>(RUNTIME_PROVIDER_IDS);

describe('MODEL_CATALOG', () => {
  it('parses as a whole against the catalog schema', () => {
    expect(() => modelCatalogSchema.parse(MODEL_CATALOG)).not.toThrow();
  });

  it('is non-empty and frozen', () => {
    expect(MODEL_CATALOG.length).toBeGreaterThan(0);
    expect(Object.isFrozen(MODEL_CATALOG)).toBe(true);
  });

  it('only references providerIds present in RUNTIME_PROVIDER_IDS', () => {
    for (const entry of MODEL_CATALOG) {
      expect(providerIds.has(entry.providerId)).toBe(true);
    }
  });

  it('never uses the id "google" (the runtime vocabulary is "gemini")', () => {
    for (const entry of MODEL_CATALOG) {
      expect(entry.providerId).not.toBe('google');
    }
  });

  it('covers anthropic, ollama (keyless), and openrouter', () => {
    const covered = new Set(MODEL_CATALOG.map((entry) => entry.providerId));
    expect(covered.has('anthropic')).toBe(true);
    expect(covered.has('ollama')).toBe(true);
    expect(covered.has('openrouter')).toBe(true);
  });

  it('keeps the stable public Sol identity alongside the reviewed managed choices', () => {
    expect(MODEL_CATALOG.filter((entry) => entry.providerId === 'worksmith-managed')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: 'gpt-5.6-sol',
          displayName: 'GPT-6.1 Sol',
          reasoningControl: 'openai-effort',
          allowedEfforts: ['light', 'medium'],
        }),
        expect.objectContaining({ modelId: 'anthropic/claude-opus-5.5' }),
        expect.objectContaining({ modelId: 'openai/gpt-6.1-sol' }),
        expect.objectContaining({ modelId: 'openai/gpt-6-luna' }),
      ])
    );
  });

  it('offers only the four ChatGPT models with conservative capabilities and the product effort ceiling', () => {
    const seat = MODEL_CATALOG.filter((entry) => entry.providerId === 'openai-chatgpt');
    expect(
      seat.map(({ modelId, displayName, contextLimit }) => ({ modelId, displayName, contextLimit }))
    ).toEqual([
      { modelId: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol (ChatGPT)', contextLimit: 500_000 },
      { modelId: 'gpt-6-astra', displayName: 'GPT-6 Astra (ChatGPT)', contextLimit: 272_000 },
      { modelId: 'gpt-6-sol', displayName: 'GPT-6 Sol (ChatGPT)', contextLimit: 272_000 },
      { modelId: 'gpt-6-luna', displayName: 'GPT-6 Luna (ChatGPT)', contextLimit: 272_000 },
    ]);
    for (const row of seat) {
      expect(row).toMatchObject({
        maxOutputTokens: 128_000,
        reasoningControl: 'openai-effort',
        allowedEfforts: ['light', 'medium'],
        image: false,
        file: false,
        audio: false,
      });
    }
  });

  it('feeds capabilitiesByModelId with three booleans per model', () => {
    for (const entry of MODEL_CATALOG) {
      expect(typeof entry.image).toBe('boolean');
      expect(typeof entry.file).toBe('boolean');
      expect(typeof entry.audio).toBe('boolean');
    }
  });

  it('keeps non-local model ids unique for model-only capability maps — or identical where two providers share a public name', () => {
    const local = new Set(
      PROVIDER_REGISTRY.filter((provider) => provider.localOnly).map((provider) => provider.id)
    );
    const cloud = MODEL_CATALOG.filter((entry) => !local.has(entry.providerId));
    const flagsById = new Map<string, string>();
    for (const entry of cloud) {
      const flags = JSON.stringify([entry.image, entry.file, entry.audio]);
      // `capabilitiesByModelId` is keyed by model id alone (W2), so a second
      // provider carrying the same id must declare the same three booleans,
      // otherwise whichever row is parsed last decides for both.
      expect(flagsById.get(entry.modelId) ?? flags).toBe(flags);
      flagsById.set(entry.modelId, flags);
    }
    const shared = cloud
      .map((entry) => entry.modelId)
      .filter((id, index, ids) => ids.indexOf(id) !== index);
    expect(shared).toEqual([]);
  });

  it('offers GPT-6 Sol on Bedrock and OpenRouter, keeping OpenRouter’s previous model', () => {
    for (const [providerId, modelId] of [
      ['bedrock', 'us.openai.gpt-6-sol'],
      ['openrouter', 'openai/gpt-6-sol'],
    ]) {
      expect(
        MODEL_CATALOG.find((row) => row.providerId === providerId && row.modelId === modelId)
      ).toMatchObject({ contextLimit: 1_050_000, maxOutputTokens: 128_000 });
    }
    expect(
      MODEL_CATALOG.some(
        (row) => row.providerId === 'openrouter' && row.modelId === 'openai/gpt-5.6-sol'
      )
    ).toBe(true);
    expect(MODEL_CATALOG.find((row) => row.modelId === 'us.openai.gpt-6-sol')?.pricingStatus).toBe(
      'price-unconfirmed'
    );
  });

  // BEDROCK-MANTLE-1 (Saad, 2026-10-06): the Bedrock Sol row is GPT-6.1 Sol. Its
  // stored id stays, so every saved agent, pin and run record still resolves.
  it('names the Bedrock Sol row GPT-6.1 Sol, offered at light and medium, medium by default', () => {
    const sol = MODEL_CATALOG.find(
      (row) => row.providerId === 'bedrock' && row.modelId === 'us.openai.gpt-6-sol'
    );
    expect(sol?.displayName).toBe('GPT-6.1 Sol (Bedrock)');
    expect(sol?.allowedEfforts).toEqual(['light', 'medium']);
    expect(defaultEffortFor('bedrock', 'us.openai.gpt-6-sol')).toBe('medium');
  });

  // MODEL-NO-HIGH-1: GPT-5.6 Sol on Bedrock only ever ran at high effort, so it
  // has no row (nothing can select, pin or admit it) and the transport refuses it
  // by name. The OpenRouter and managed GPT-5.6 Sol ids are other routes.
  it('carries no Bedrock GPT-5.6 Sol row and names it as the one retired route', () => {
    expect(
      MODEL_CATALOG.some(
        (entry) => entry.providerId === 'bedrock' && entry.modelId === 'us.openai.gpt-5.6-sol'
      )
    ).toBe(false);
    expect(isRetiredRoute({ providerId: 'bedrock', modelId: 'us.openai.gpt-5.6-sol' })).toBe(true);
    for (const [providerId, modelId] of [
      ['bedrock', 'us.openai.gpt-6-sol'],
      ['openai-chatgpt', 'gpt-6.1-sol'],
      ['openrouter', 'openai/gpt-5.6-sol'],
      ['worksmith-managed', 'gpt-5.6-sol'],
    ] as const) {
      expect(isRetiredRoute({ providerId, modelId })).toBe(false);
      expect(
        MODEL_CATALOG.some((entry) => entry.providerId === providerId && entry.modelId === modelId)
      ).toBe(true);
    }
  });

  it('identifies only local/cloud model-id collisions as unroutable', () => {
    expect(
      localModelIdCollidesWithCloudCatalog(
        'ollama',
        'claude-sonnet-4-5',
        MODEL_CATALOG,
        PROVIDER_REGISTRY
      )
    ).toBe(true);
    expect(
      localModelIdCollidesWithCloudCatalog(
        'llamacpp',
        'shared-local-model',
        MODEL_CATALOG,
        PROVIDER_REGISTRY
      )
    ).toBe(false);
    expect(
      localModelIdCollidesWithCloudCatalog(
        'anthropic',
        'claude-sonnet-4-5',
        MODEL_CATALOG,
        PROVIDER_REGISTRY
      )
    ).toBe(false);
  });

  // A per-generation output ceiling is what keeps a long answer from being
  // truncated mid-step, and it has to be per model: sending a frontier-sized
  // max_tokens to a 32K-context local model is a provider-side rejection.
  it('carries a per-model output ceiling that fits inside that model context window', () => {
    for (const entry of MODEL_CATALOG) {
      expect(
        entry.maxOutputTokens,
        `${entry.providerId}/${entry.modelId} has no maxOutputTokens`
      ).toBeTypeOf('number');
      if (entry.contextLimit === undefined || entry.maxOutputTokens === undefined) continue;
      expect(entry.maxOutputTokens).toBeLessThanOrEqual(entry.contextLimit);
    }
  });

  it('never leaves a catalog model on a ceiling too small for a long answer', () => {
    for (const entry of MODEL_CATALOG) {
      // Private-test managed attempts have the operator's conservative output cap.
      expect(entry.maxOutputTokens ?? 0).toBeGreaterThanOrEqual(
        entry.providerId === 'worksmith-managed' ? 4_096 : 8_192
      );
    }
  });

  it('every allowedEffort produces a valid per-family option', () => {
    for (const entry of MODEL_CATALOG) {
      for (const effort of entry.allowedEfforts) {
        const option = mapEffortToProviderOption(effort, entry.reasoningControl);
        expect(option).toBeTypeOf('object');
      }
    }
  });

  // W2-CAT-18: every catalog entry's reasoningControl must be representable in
  // the provider's actual option schema. addProviderOptionIssues in the LOCKED
  // provider-descriptor maps some providers (openrouter, keyless locals, …) to
  // schemas that carry NO reasoning field, so a catalog entry declaring an
  // effort-bearing control for such a provider is rejected at the runtime
  // boundary. Mechanically cross-check by building the mapped option for every
  // allowed effort and parsing the full selection through providerSelectionSchema
  // for that entry's providerId/modelId. Fails the moment anyone reintroduces an
  // unrepresentable control.
  it('every allowedEffort maps to an option the provider selection schema accepts', () => {
    for (const entry of MODEL_CATALOG) {
      for (const effort of entry.allowedEfforts) {
        const option = mapEffortToProviderOption(effort, entry.reasoningControl);
        const result = providerSelectionSchema.safeParse({
          providerId: entry.providerId,
          modelId: entry.modelId,
          options: option,
        });
        expect(
          result.success,
          `${entry.providerId}/${entry.modelId} effort "${effort}" (control "${entry.reasoningControl}") ` +
            `produced an option the provider selection schema rejects: ${JSON.stringify(option)}`
        ).toBe(true);
      }
    }
  });

  // A 'none' control must genuinely carry no effort (already enforced by the
  // entry schema), but also its empty mapped option must parse — proving the
  // whole catalog round-trips through the runtime boundary regardless of control.
  it('reasoningControl "none" entries still parse an empty option through the selection schema', () => {
    for (const entry of MODEL_CATALOG) {
      if (entry.reasoningControl !== 'none') continue;
      const result = providerSelectionSchema.safeParse({
        providerId: entry.providerId,
        modelId: entry.modelId,
        options: mapEffortToProviderOption('high', 'none'),
      });
      expect(result.success, `${entry.providerId}/${entry.modelId}`).toBe(true);
    }
  });
});

describe('modelCatalogEntrySchema', () => {
  const base = {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-1',
    displayName: 'Claude Opus 4.1',
    reasoningControl: 'anthropic-budget',
    allowedEfforts: ['medium', 'high'],
    image: true,
    file: true,
    audio: false,
  } as const;

  it('accepts a minimal valid entry (contextLimit optional)', () => {
    expect(() => modelCatalogEntrySchema.parse(base)).not.toThrow();
  });

  it('rejects an unknown provider id', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, providerId: 'not-a-provider' })
    ).toThrow();
  });

  it('rejects unknown keys (strict)', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, baseUrl: 'https://example.com' })
    ).toThrow();
  });

  it('rejects an unknown effort in allowedEfforts', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, allowedEfforts: ['medium', 'insane'] })
    ).toThrow();
  });

  it('rejects duplicate efforts', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, allowedEfforts: ['high', 'high'] })
    ).toThrow();
  });

  it('rejects a control with no allowed efforts', () => {
    expect(() => modelCatalogEntrySchema.parse({ ...base, allowedEfforts: [] })).toThrow();
  });

  it('rejects reasoningControl "none" carrying allowed efforts', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({
        ...base,
        reasoningControl: 'none',
        allowedEfforts: ['high'],
      })
    ).toThrow();
  });

  it('accepts reasoningControl "none" with empty efforts', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({
        ...base,
        reasoningControl: 'none',
        allowedEfforts: [],
      })
    ).not.toThrow();
  });

  it('rejects an empty displayName', () => {
    expect(() => modelCatalogEntrySchema.parse({ ...base, displayName: '' })).toThrow();
  });

  it('rejects a non-integer contextLimit', () => {
    expect(() => modelCatalogEntrySchema.parse({ ...base, contextLimit: 1.5 })).toThrow();
  });

  it('rejects a maxOutputTokens larger than the context window', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, contextLimit: 32_768, maxOutputTokens: 64_000 })
    ).toThrow();
  });

  it('accepts a maxOutputTokens within the context window', () => {
    expect(() =>
      modelCatalogEntrySchema.parse({ ...base, contextLimit: 200_000, maxOutputTokens: 64_000 })
    ).not.toThrow();
  });
});

describe('catalog / effort vocabulary equivalence', () => {
  it('EFFORT_IDS is the renderer 5-level vocabulary', () => {
    expect([...EFFORT_IDS]).toEqual(['light', 'medium', 'high', 'extra-high', 'ultra']);
  });

  it('every catalog reasoningControl is a valid control', () => {
    for (const entry of MODEL_CATALOG) {
      expect(() => reasoningControlSchema.parse(entry.reasoningControl)).not.toThrow();
    }
  });
});

describe('mapEffortToProviderOption', () => {
  it('maps openai-effort to a reasoningEffort the openai option schema accepts', () => {
    for (const effort of EFFORT_IDS) {
      const option = mapEffortToProviderOption(effort, 'openai-effort');
      expect(option).toHaveProperty('reasoningEffort');
      // The produced field must parse as a genuine per-family provider option.
      expect(() => openAIProviderOptionsSchema.parse(option)).not.toThrow();
    }
  });

  it('maps anthropic-budget to a reasoningBudgetTokens the anthropic schema accepts', () => {
    for (const effort of EFFORT_IDS) {
      const option = mapEffortToProviderOption(effort, 'anthropic-budget');
      expect(option).toHaveProperty('reasoningBudgetTokens');
      expect(() => anthropicProviderOptionsSchema.parse(option)).not.toThrow();
    }
  });

  it('maps gemini-budget to a thinkingBudget the google schema accepts', () => {
    for (const effort of EFFORT_IDS) {
      const option = mapEffortToProviderOption(effort, 'gemini-budget');
      expect(option).toHaveProperty('thinkingBudget');
      expect(() => googleProviderOptionsSchema.parse(option)).not.toThrow();
    }
  });

  it('collapses the 5-level effort into the openai 4-level enum (no extra-high/ultra leak)', () => {
    const allowed = new Set(['minimal', 'low', 'medium', 'high']);
    for (const effort of EFFORT_IDS) {
      const option = mapEffortToProviderOption(effort, 'openai-effort') as {
        reasoningEffort: string;
      };
      expect(allowed.has(option.reasoningEffort)).toBe(true);
    }
  });

  it('returns an empty object for reasoningControl "none"', () => {
    expect(mapEffortToProviderOption('high', 'none')).toEqual({});
  });

  it('rejects (via schema) an effort outside the 5-level vocabulary before mapping', () => {
    expect(() => effortIdSchema.parse('insane')).toThrow();
  });
});
