import { describe, expect, it } from 'vitest';
import {
  agentModelPinSchema,
  channelMap,
  inferenceSourceSchema,
  MODEL_CAPABILITIES,
  modelSourceViewSchema,
  QUOTA_SCHEMA_VERSION,
  RUN_ORIGINS,
  SOURCE_ELIGIBILITIES,
  SOURCE_KINDS,
  setAgentModelPinRequestSchema,
  setSourceFallbackRequestSchema,
  setWorkspaceModelDefaultRequestSchema,
  sourceAdoptionOptionSchema,
  sourceModelChoiceSchema,
  sourceQuotaSchema,
  WORKSPACE_TOOL_SLOTS,
  workspaceDefaultPinsSchema,
  workspaceToolDefaultsSchema,
} from '../src/index.js';

/**
 * W4 §3.2-4 contract tests. These pin the SHAPES phase 2 consumes: the source
 * vocabulary, the versioned quota collection (including the fact that the Codex
 * Session/Weekly/banked shape is one INSTANCE of it), and the pin tuple.
 */

const observedAt = '2026-08-21T09:00:00.000Z';

describe('the source vocabulary', () => {
  it('names four kinds and two eligibility policies', () => {
    expect([...SOURCE_KINDS]).toEqual([
      'api_key',
      'oauth_subscription',
      'local_process',
      'local_runtime',
    ]);
    expect([...SOURCE_ELIGIBILITIES]).toEqual(['unrestricted', 'interactive_only']);
  });

  it('ships two capabilities — the ratified A1 cut removed `web`', () => {
    expect([...MODEL_CAPABILITIES]).toEqual(['reasoning', 'fast']);
  });

  it('keeps A1 web and every ratified media/voice job on concrete workspace slots', () => {
    expect([...WORKSPACE_TOOL_SLOTS]).toEqual([
      'web',
      'image',
      'video',
      'music',
      'audio',
      'tts',
      'stt',
    ]);
    expect(
      workspaceToolDefaultsSchema.safeParse({
        media: { sourceId: 'x', modelId: 'y', effort: null },
      }).success
    ).toBe(false);
  });

  it('carries a run-origin vocabulary WIDER than howStarted', () => {
    // `howStarted` is user | schedule | event and cannot see A2A or a review
    // fork (plan §10.2-2). The dispatch seam decides over this instead.
    expect([...RUN_ORIGINS]).toEqual(['user', 'schedule', 'event', 'a2a', 'review_fork']);
  });
});

describe('sourceModelChoiceSchema', () => {
  const choice = (length: number) => ({
    modelId: `m${'x'.repeat(length - 1)}`,
    displayName: 'L'.repeat(length),
    allowedEfforts: [],
    image: false,
    audio: false,
  });

  it.each([
    129, 256,
  ])('preserves a valid %i-character discovered model ID and display name', (length) => {
    const parsed = sourceModelChoiceSchema.parse(choice(length));
    expect(parsed.modelId).toBe(choice(length).modelId);
    expect(parsed.displayName).toHaveLength(length);
  });

  it('refuses model IDs and display names beyond the runtime discovery bound', () => {
    expect(sourceModelChoiceSchema.safeParse(choice(257)).success).toBe(false);
  });
});

describe('sourceQuotaSchema', () => {
  it("expresses Codex's Session + Weekly + banked reset as ONE instance", () => {
    const parsed = sourceQuotaSchema.parse({
      schemaVersion: QUOTA_SCHEMA_VERSION,
      observedAt,
      windows: [
        {
          id: 'session',
          label: 'Session',
          role: 'session',
          usedPct: 41.5,
          resetsAt: '2026-08-21T14:00:00.000Z',
        },
        {
          id: 'weekly',
          label: 'Weekly',
          role: 'weekly',
          usedPct: 88,
          resetsAt: '2026-08-24T00:00:00.000Z',
          bankedResetsAt: '2026-08-22T00:00:00.000Z',
        },
      ],
    });
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.windows[1]?.bankedResetsAt).toBe('2026-08-22T00:00:00.000Z');
  });

  it('expresses a five-window provider and a credits balance without a migration', () => {
    const parsed = sourceQuotaSchema.parse({
      schemaVersion: QUOTA_SCHEMA_VERSION,
      observedAt,
      windows: [
        { id: 'five-hour', label: '5-hour', usedPct: 12 },
        { id: 'weekly', label: 'Weekly', usedPct: 30 },
        { id: 'daily', label: 'Daily', usedPct: 4 },
      ],
      balances: [{ id: 'credits', label: 'Credits', remainingUnits: 1_200, unit: 'credits' }],
    });
    expect(parsed.windows).toHaveLength(3);
    expect(parsed.balances?.[0]?.unit).toBe('credits');
  });

  it('defaults an unlabelled window role to `other` rather than guessing Session', () => {
    const parsed = sourceQuotaSchema.parse({
      schemaVersion: QUOTA_SCHEMA_VERSION,
      observedAt,
      windows: [{ id: 'w', label: 'Window' }],
    });
    expect(parsed.windows[0]?.role).toBe('other');
  });

  it('refuses an EMPTY collection — nothing reported is null, never a blank card', () => {
    expect(
      sourceQuotaSchema.safeParse({ schemaVersion: QUOTA_SCHEMA_VERSION, observedAt, windows: [] })
        .success
    ).toBe(false);
  });

  it('refuses duplicate window ids, which a re-probe could not reconcile', () => {
    expect(
      sourceQuotaSchema.safeParse({
        schemaVersion: QUOTA_SCHEMA_VERSION,
        observedAt,
        windows: [
          { id: 'session', label: 'a' },
          { id: 'session', label: 'b' },
        ],
      }).success
    ).toBe(false);
  });

  it('refuses a window that reports more use than its own limit', () => {
    expect(
      sourceQuotaSchema.safeParse({
        schemaVersion: QUOTA_SCHEMA_VERSION,
        observedAt,
        windows: [{ id: 'w', label: 'W', usedUnits: 10, limitUnits: 5 }],
      }).success
    ).toBe(false);
  });

  it('refuses an unknown schema version rather than mis-rendering it', () => {
    expect(
      sourceQuotaSchema.safeParse({
        schemaVersion: QUOTA_SCHEMA_VERSION + 1,
        observedAt,
        windows: [{ id: 'w', label: 'W' }],
      }).success
    ).toBe(false);
  });
});

describe('inferenceSourceSchema', () => {
  const base = {
    id: 'src-1',
    providerId: 'moonshot',
    accountLabel: 'Kimi Code',
    status: 'connected',
    keyReference: 'keychain:provider:11111111-1111-4111-8111-111111111111',
    baseUrl: null,
    createdAt: observedAt,
    updatedAt: observedAt,
  };

  it('grows the provider connection by kind / eligibility / quota / cooldown / fallback', () => {
    const parsed = inferenceSourceSchema.parse({
      ...base,
      kind: 'oauth_subscription',
      eligibility: 'interactive_only',
      quota: null,
      cooldownUntil: null,
      frozen: false,
      fallback: { reasoning: { to: [{ sourceId: 'src-2' }] } },
    });
    expect(parsed.eligibility).toBe('interactive_only');
    expect(parsed.fallback?.reasoning?.to[0]?.sourceId).toBe('src-2');
  });

  it('admits an UNCLASSIFIED legacy row — the additive migration leaves nulls', () => {
    const parsed = inferenceSourceSchema.parse({
      ...base,
      kind: null,
      eligibility: null,
      quota: null,
      cooldownUntil: null,
      frozen: false,
      fallback: null,
    });
    expect(parsed.kind).toBeNull();
  });

  it('refuses a fallback entry with an empty chain — absent means never fall back', () => {
    expect(
      inferenceSourceSchema.safeParse({
        ...base,
        kind: 'api_key',
        eligibility: 'unrestricted',
        quota: null,
        cooldownUntil: null,
        frozen: false,
        fallback: { reasoning: { to: [] } },
      }).success
    ).toBe(false);
  });
});

describe('the pin tuple', () => {
  it('reads (agent_id, capability, source_id, model_id, effort)', () => {
    const parsed = agentModelPinSchema.parse({
      agentId: 'agent-1',
      capability: 'reasoning',
      sourceId: 'src-1',
      modelId: 'claude-opus-4-1',
      effort: 'high',
      createdAt: observedAt,
      updatedAt: observedAt,
    });
    expect(parsed.capability).toBe('reasoning');
    expect(parsed.effort).toBe('high');
  });

  it('refuses an effort outside the protocol ladder', () => {
    expect(
      agentModelPinSchema.safeParse({
        agentId: 'agent-1',
        capability: 'fast',
        sourceId: 'src-1',
        modelId: 'm',
        effort: 'turbo',
        createdAt: observedAt,
        updatedAt: observedAt,
      }).success
    ).toBe(false);
  });

  it('spells INHERIT as a null pin, never as a sentinel value', () => {
    const parsed = setAgentModelPinRequestSchema.parse({
      agentId: 'agent-1',
      capability: 'fast',
      pin: null,
    });
    expect(parsed.pin).toBeNull();
  });

  it('writes exactly one workspace default at a time', () => {
    expect(
      setWorkspaceModelDefaultRequestSchema.safeParse({
        capability: 'reasoning',
        pin: { sourceId: 'src-1', modelId: 'm', effort: null },
      }).success
    ).toBe(true);
  });

  it('requires every public fallback rung to name its exact target model', () => {
    expect(
      setSourceFallbackRequestSchema.safeParse({
        sourceId: 'src-1',
        fallback: { reasoning: { to: [{ sourceId: 'src-2' }] } },
      }).success
    ).toBe(false);
    expect(
      setSourceFallbackRequestSchema.safeParse({
        sourceId: 'src-1',
        fallback: { reasoning: { to: [{ sourceId: 'src-2', modelId: 'installed-model' }] } },
      }).success
    ).toBe(true);
  });
});

describe('workspaceDefaultPinsSchema (narrowed by W4)', () => {
  it('is keyed by the capability enum and stays partial', () => {
    expect(
      workspaceDefaultPinsSchema.parse({
        reasoning: { sourceId: 'src-1', modelId: 'm', effort: null },
      })
    ).toEqual({ reasoning: { sourceId: 'src-1', modelId: 'm', effort: null } });
    expect(
      workspaceDefaultPinsSchema.safeParse({
        web: { sourceId: 'src-1', modelId: 'm', effort: null },
      }).success
    ).toBe(false);
  });
});

describe('the models channel additions', () => {
  it('answers listSources with sources, pins and workspace defaults in ONE read', () => {
    const response = channelMap.models.listSources.response.parse({
      ok: true,
      value: {
        sources: [],
        pins: [],
        workspaceDefaults: null,
        toolDefaults: {},
        addOptions: [],
        agentModalities: {},
        modalityDefaults: {},
      },
    });
    expect(response.ok).toBe(true);
  });

  it('carries no key field on any source channel', () => {
    expect(
      channelMap.models.setAgentPin.request.safeParse({
        agentId: 'agent-1',
        capability: 'reasoning',
        pin: { sourceId: 'src-1', modelId: 'm', effort: null },
        key: 'sk-live',
      }).success
    ).toBe(false);
  });

  it('requires unavailable and disabled rows to carry an honest reason', () => {
    const source = {
      id: 'src-1',
      providerId: 'openrouter',
      accountLabel: 'OpenRouter key',
      status: 'connected',
      keyReference: 'keychain:provider:11111111-1111-4111-8111-111111111111',
      baseUrl: null,
      createdAt: observedAt,
      updatedAt: observedAt,
      kind: 'api_key',
      eligibility: 'unrestricted',
      quota: null,
      cooldownUntil: null,
      frozen: false,
      fallback: null,
      models: [],
      selectable: false,
      unavailableReason: null,
      fallbackCapabilities: [],
      quotaRefreshSupported: true,
      usedBy: [],
    };
    expect(modelSourceViewSchema.safeParse(source).success).toBe(false);
    expect(
      sourceAdoptionOptionSchema.safeParse({
        id: 'kimi-code',
        providerId: 'moonshot',
        label: 'Kimi Code',
        kind: 'oauth_subscription',
        models: [],
        adoptable: false,
        disabledReason: null,
      }).success
    ).toBe(false);
  });
});
