import { describe, expect, it } from 'vitest';
import {
  channelMap,
  connectionStatusSchema,
  createPublicError,
  MODEL_CATALOG,
  PROVIDER_REGISTRY,
  RUNTIME_LIMITS,
} from '../src/index.js';

/**
 * The `models` namespace carries the public renderer→main model-management
 * surface. Exactly one channel (`connectProvider`) may transport a plaintext
 * key, and it terminates in main. Every other channel is handle-only: a `key`
 * field on any of them must be rejected by the strict request schema.
 */

const models = channelMap.models;

describe('channelMap.tasks turn replies', () => {
  const turn = {
    runId: 'run-1',
    prompt: 'Continue from the quoted message',
    projectId: null,
    selection: {
      providerId: 'bedrock',
      model: 'us.openai.gpt-5.6-sol',
      effort: 'high' as const,
      speed: 'standard' as const,
    },
    status: 'done' as const,
    replyToId: 'message-quoted',
    createdAt: '2026-09-17T00:00:00.000Z',
  };

  it('returns the optional canonical reply target on a durable turn', () => {
    expect(channelMap.tasks.listTurns.response.parse(ok({ turns: [turn] }))).toEqual(
      ok({ turns: [turn] })
    );
  });

  it('keeps legacy turns without a reply target compatible', () => {
    const { replyToId: _drop, ...legacy } = turn;
    expect(() => channelMap.tasks.listTurns.response.parse(ok({ turns: [legacy] }))).not.toThrow();
  });

  it('rejects a malformed reply target', () => {
    expect(() =>
      channelMap.tasks.listTurns.response.parse(ok({ turns: [{ ...turn, replyToId: '' }] }))
    ).toThrow();
  });
});

const validConnection = {
  id: 'conn-1',
  providerId: 'anthropic',
  accountLabel: 'Work',
  status: 'connected' as const,
  keyReference: 'safe-storage:provider:abc123',
  baseUrl: null,
  createdAt: '2026-07-20T00:00:00.000Z',
  updatedAt: '2026-07-20T00:00:00.000Z',
};

const validCatalogEntry = {
  providerId: 'anthropic',
  modelId: 'claude-opus-4-1',
  displayName: 'Claude Opus 4.1',
  contextLimit: 200_000,
  reasoningControl: 'anthropic-budget',
  allowedEfforts: ['medium', 'high'],
  image: true,
  file: true,
  audio: false,
};

const ok = <T>(value: T) => ({ ok: true as const, value });

describe('channelMap.models', () => {
  it('declares model management, activity/default overrides, W4 sources and ChatGPT sign-in channels', () => {
    expect(Object.keys(models).sort()).toEqual(
      [
        'connectProvider',
        'cancelProviderConnect',
        'disconnectProvider',
        'listCatalog',
        'listConnections',
        'listLocalModels',
        'listProviders',
        'testConnection',
        // W4 (plan §7 W4 Contracts). Stubbed in main until the sources relay
        // lands — TODO(W4:sources-relay).
        'listSources',
        'setAgentPin',
        'setAgentActivityModel',
        'setAgentModelFollowsDefault',
        'setSourceFallback',
        'setWorkspaceDefault',
        'refreshSourceQuota',
        // L3 (D-55): the per-agent media-modality matrix and its workspace
        // defaults — a second axis from the reasoning/fast capability pins.
        'setAgentModality',
        'setWorkspaceModality',
        // D-52: the ChatGPT-subscription device handshake. Three channels
        // because the user is part of it twice — shown a code, then finishing in
        // a browser — and may back out of it; none carries a credential.
        'beginChatGptSignIn',
        'pollChatGptSignIn',
        'cancelChatGptSignIn',
        // R18a: adopt the Codex CLI's own sign-in as our grant, opt-in from the tile.
        'importCodexCliSignIn',
      ].sort()
    );
  });

  it('every channel is a plain invoke channel', () => {
    for (const channel of Object.values({ ...models })) {
      expect(channel.kind).toBe('invoke');
    }
  });
});

describe('channelMap.account', () => {
  it('preserves session/catalogue methods and registers the dedicated credit reads', () => {
    expect(Object.keys(channelMap.account).sort()).toEqual(
      [
        'get',
        'catalogue',
        'signIn',
        'signOut',
        'withdrawSignIn',
        'credit',
        'usage',
        'taskUsage',
      ].sort()
    );
    for (const channel of Object.values(channelMap.account)) expect(channel.kind).toBe('invoke');
  });
});

describe('models.listProviders', () => {
  const channel = models.listProviders;

  it('takes no request', () => {
    expect(() => channel.request.parse(undefined)).not.toThrow();
  });

  it('accepts the frozen registry as its response', () => {
    expect(() => channel.response.parse([...PROVIDER_REGISTRY])).not.toThrow();
  });

  it('surfaces only non-secret registry attributes (no key material in the shape)', () => {
    const parsed = channel.response.parse([...PROVIDER_REGISTRY]);
    for (const tile of parsed) {
      expect(tile).not.toHaveProperty('key');
      expect(tile).not.toHaveProperty('keyReference');
    }
  });
});

describe('models.listConnections', () => {
  const channel = models.listConnections;

  it('takes no request', () => {
    expect(() => channel.request.parse(undefined)).not.toThrow();
  });

  it('accepts an array of handle-only connections', () => {
    expect(() => channel.response.parse([validConnection])).not.toThrow();
  });

  it('rejects a connection response carrying a plaintext key', () => {
    expect(() =>
      channel.response.parse([{ ...validConnection, key: 'sk-ant-plaintext-secret' }])
    ).toThrow();
  });

  it('rejects an oversized connection array', () => {
    const many = Array.from({ length: 20_000 }, (_unused, index) => ({
      ...validConnection,
      id: `conn-${index}`,
    }));
    expect(() => channel.response.parse(many)).toThrow();
  });
});

describe('models.connectProvider', () => {
  const channel = models.connectProvider;

  const validRequest = {
    providerId: 'anthropic',
    accountLabel: 'Work',
    baseUrl: 'https://api.anthropic.com',
    key: 'sk-ant-a-user-pasted-key-value-1234567890',
  };

  it('accepts a full request with baseUrl and key', () => {
    expect(() => channel.request.parse(validRequest)).not.toThrow();
  });

  it('accepts a request without baseUrl (optional)', () => {
    const { baseUrl: _drop, ...withoutBaseUrl } = validRequest;
    expect(() => channel.request.parse(withoutBaseUrl)).not.toThrow();
  });

  it('accepts a keyless request that omits the key entirely (local provider)', () => {
    const { key: _dropKey, baseUrl: _dropBaseUrl, ...keyless } = validRequest;
    expect(() =>
      channel.request.parse({ ...keyless, providerId: 'ollama', accountLabel: 'Local' })
    ).not.toThrow();
  });

  it('still rejects an empty-string key even though the field is optional', () => {
    // Absence expresses "keyless"; an explicit empty string is a degenerate value.
    expect(() => channel.request.parse({ ...validRequest, key: '' })).toThrow();
  });

  it('rejects an empty key', () => {
    expect(() => channel.request.parse({ ...validRequest, key: '' })).toThrow();
  });

  it('rejects a key that exceeds the length bound', () => {
    const huge = 'k'.repeat(RUNTIME_LIMITS.requestBytes + 1);
    expect(() => channel.request.parse({ ...validRequest, key: huge })).toThrow();
  });

  it('rejects an oversized request (byte cap)', () => {
    const padded = { ...validRequest, accountLabel: 'a'.repeat(RUNTIME_LIMITS.requestBytes) };
    expect(() => channel.request.parse(padded)).toThrow();
  });

  it('rejects unknown request keys (strict)', () => {
    expect(() => channel.request.parse({ ...validRequest, extra: true })).toThrow();
  });

  it('rejects an unknown provider id', () => {
    expect(() =>
      channel.request.parse({ ...validRequest, providerId: 'not-a-provider' })
    ).toThrow();
  });

  it('rejects an empty accountLabel', () => {
    expect(() => channel.request.parse({ ...validRequest, accountLabel: '' })).toThrow();
  });

  it('returns a handle-only connection on success', () => {
    expect(() => channel.response.parse(ok({ connection: validConnection }))).not.toThrow();
  });

  it('rejects a success response whose connection carries a plaintext key', () => {
    expect(() =>
      channel.response.parse(ok({ connection: { ...validConnection, key: 'sk-ant-secret' } }))
    ).toThrow();
  });

  it('accepts a typed public error response', () => {
    expect(() =>
      channel.response.parse({ ok: false, error: createPublicError('credential_unavailable') })
    ).not.toThrow();
  });
});

describe('models.disconnectProvider', () => {
  const channel = models.disconnectProvider;

  it('accepts a connectionId request', () => {
    expect(() => channel.request.parse({ connectionId: 'conn-1' })).not.toThrow();
  });

  it('rejects a request carrying a key field', () => {
    expect(() => channel.request.parse({ connectionId: 'conn-1', key: 'sk-ant-secret' })).toThrow();
  });

  it('rejects an oversized connectionId', () => {
    expect(() =>
      channel.request.parse({ connectionId: 'c'.repeat(RUNTIME_LIMITS.idCharacters + 1) })
    ).toThrow();
  });

  it('returns an ok acknowledgement', () => {
    expect(() => channel.response.parse(ok({ ok: true }))).not.toThrow();
  });
});

describe('models.testConnection', () => {
  const channel = models.testConnection;

  it('accepts a connectionId request', () => {
    expect(() => channel.request.parse({ connectionId: 'conn-1' })).not.toThrow();
  });

  it('rejects a request carrying a key field', () => {
    expect(() => channel.request.parse({ connectionId: 'conn-1', key: 'sk-ant-secret' })).toThrow();
  });

  it('returns a connection status', () => {
    for (const status of connectionStatusSchema.options) {
      expect(() => channel.response.parse(ok({ status }))).not.toThrow();
    }
  });

  it('rejects an unknown status', () => {
    expect(() => channel.response.parse(ok({ status: 'nope' }))).toThrow();
  });
});

describe('models.listCatalog', () => {
  const channel = models.listCatalog;

  it('takes no request', () => {
    expect(() => channel.request.parse(undefined)).not.toThrow();
  });

  it('accepts the curated catalog as its response', () => {
    expect(() => channel.response.parse([...MODEL_CATALOG])).not.toThrow();
  });

  it('accepts a single valid catalog entry', () => {
    expect(() => channel.response.parse([validCatalogEntry])).not.toThrow();
  });

  it('rejects a catalog entry carrying a key field (strict)', () => {
    expect(() =>
      channel.response.parse([{ ...validCatalogEntry, key: 'sk-ant-secret' }])
    ).toThrow();
  });
});

describe('models.listLocalModels', () => {
  const channel = models.listLocalModels;
  const discovery = {
    connectionId: 'conn-local-1',
    providerId: 'ollama' as const,
    status: 'fresh' as const,
    models: [{ providerId: 'ollama' as const, modelId: 'qwen2.5:7b', displayName: 'qwen2.5:7b' }],
    discoveredAt: '2026-07-22T00:00:00.000Z',
  };

  it('accepts only a strict bounded connection request', () => {
    expect(() => channel.request.parse({ connectionId: 'conn-local-1' })).not.toThrow();
    expect(() =>
      channel.request.parse({ connectionId: 'conn-local-1', key: 'plaintext-secret' })
    ).toThrow();
    expect(() =>
      channel.request.parse({ connectionId: 'x'.repeat(RUNTIME_LIMITS.idCharacters + 1) })
    ).toThrow();
  });

  it('accepts fresh and explicit stale/unavailable discoveries', () => {
    expect(() => channel.response.parse(ok(discovery))).not.toThrow();
    expect(() => channel.response.parse(ok({ ...discovery, status: 'stale' }))).not.toThrow();
    expect(() =>
      channel.response.parse(
        ok({ ...discovery, status: 'unavailable', models: [], discoveredAt: null })
      )
    ).not.toThrow();
  });

  it('rejects cross-provider, secret-bearing, and oversized model results', () => {
    expect(() =>
      channel.response.parse(
        ok({
          ...discovery,
          models: [{ providerId: 'lmstudio', modelId: 'qwen', displayName: 'qwen' }],
        })
      )
    ).toThrow();
    expect(() => channel.response.parse(ok({ ...discovery, key: 'plaintext-secret' }))).toThrow();
    expect(() =>
      channel.response.parse(
        ok({ ...discovery, models: Array.from({ length: 513 }, () => discovery.models[0]) })
      )
    ).toThrow();
  });
});

describe('channelMap.agents', () => {
  const agents = channelMap.agents;

  const validAgent = {
    id: 'agent-finance',
    name: 'Finance',
    avatarGlyph: 'F',
    accentColor: '#2e7d32',
    description: 'Keeps the books tidy and the numbers honest',
    persona: 'Be precise with money. Never guess at a figure.',
    defaultProviderId: 'anthropic' as const,
    defaultModelId: 'anthropic/claude-sonnet',
    defaultEffort: 'high' as const,
    approvalPosture: 'ask-before-changes' as const,
    paused: false,
    createdAt: '2026-07-22T00:00:00.000Z',
    updatedAt: '2026-07-22T00:00:00.000Z',
  };

  const validCreate = {
    name: 'Finance',
    avatarGlyph: 'F',
    accentColor: '#2e7d32',
    description: 'Keeps the books tidy and the numbers honest',
    persona: 'Be precise with money. Never guess at a figure.',
    defaultProviderId: 'anthropic' as const,
    defaultModelId: 'anthropic/claude-sonnet',
    defaultEffort: 'high' as const,
    approvalPosture: 'ask-before-changes' as const,
  };

  it('declares the roster channels plus the Log-chip read, all plain invoke', () => {
    // `listActivity` joined the namespace with the Agent-desk adaptation: an
    // agent's activity log hangs off the agent, so it lives beside its roster.
    expect(Object.keys(agents).sort()).toEqual([
      'archive',
      'create',
      'deleteTranscript',
      'exportTranscript',
      'get',
      'getTranscriptRetention',
      'list',
      'listActivity',
      'listArchived',
      'onboardingAction',
      'restore',
      'update',
    ]);
    for (const channel of Object.values(agents)) {
      expect(channel.kind).toBe('invoke');
    }
  });

  describe('agents.list', () => {
    const channel = agents.list;

    it('takes no request and round-trips a roster', () => {
      expect(() => channel.request.parse(undefined)).not.toThrow();
      expect(() => channel.response.parse([validAgent])).not.toThrow();
    });

    it('rejects an oversized roster', () => {
      const many = Array.from({ length: 1_001 }, (_unused, index) => ({
        ...validAgent,
        id: `agent-${index}`,
      }));
      expect(() => channel.response.parse(many)).toThrow();
    });
  });

  describe('agents.get', () => {
    const channel = agents.get;

    it('accepts an agentId request and returns an agent', () => {
      expect(() => channel.request.parse({ agentId: 'agent-finance' })).not.toThrow();
      expect(() => channel.response.parse(ok({ agent: validAgent }))).not.toThrow();
    });

    it('rejects unknown request keys (strict)', () => {
      expect(() => channel.request.parse({ agentId: 'agent-finance', extra: true })).toThrow();
    });

    it('returns not_found for an unknown agent', () => {
      expect(() =>
        channel.response.parse({ ok: false, error: createPublicError('not_found') })
      ).not.toThrow();
    });
  });

  describe('agents.create', () => {
    const channel = agents.create;

    it('accepts a full creation request', () => {
      expect(() => channel.request.parse(validCreate)).not.toThrow();
    });

    it('rejects a request that tries to assign server-owned fields', () => {
      for (const injection of [
        { id: 'agent-forced' },
        { createdAt: '2026-07-22T00:00:00.000Z' },
        { updatedAt: '2026-07-22T00:00:00.000Z' },
        { paused: true },
      ]) {
        expect(() => channel.request.parse({ ...validCreate, ...injection })).toThrow();
      }
    });

    it('enforces the tight string bounds', () => {
      expect(() => channel.request.parse({ ...validCreate, name: '' })).toThrow();
      expect(() => channel.request.parse({ ...validCreate, name: 'n'.repeat(61) })).toThrow();
      expect(() => channel.request.parse({ ...validCreate, name: 'line\nbreak' })).toThrow();
      expect(() =>
        channel.request.parse({ ...validCreate, description: 'd'.repeat(201) })
      ).toThrow();
      expect(() =>
        channel.request.parse({ ...validCreate, description: 'has\nnewline' })
      ).toThrow();
      expect(() => channel.request.parse({ ...validCreate, persona: 'p'.repeat(2_001) })).toThrow();
      // A persona may span multiple lines up to its cap.
      expect(() =>
        channel.request.parse({ ...validCreate, persona: 'Line one.\nLine two.' })
      ).not.toThrow();
    });

    it('rejects a malformed accent colour and empty defaults', () => {
      expect(() => channel.request.parse({ ...validCreate, accentColor: 'green' })).toThrow();
      expect(() => channel.request.parse({ ...validCreate, defaultModelId: '' })).toThrow();
      expect(() => channel.request.parse({ ...validCreate, defaultEffort: 'turbo' })).toThrow();
      expect(() => channel.request.parse({ ...validCreate, avatarGlyph: '' })).toThrow();
    });

    it('returns the server-assigned agent on success', () => {
      expect(() => channel.response.parse(ok({ agent: validAgent }))).not.toThrow();
    });
  });

  describe('agents.update', () => {
    const channel = agents.update;

    it('accepts a partial patch of the mutable fields', () => {
      expect(() =>
        channel.request.parse({ agentId: 'agent-finance', patch: { name: 'Finance Ops' } })
      ).not.toThrow();
    });

    it('carries pause and resume through the paused patch', () => {
      expect(() =>
        channel.request.parse({ agentId: 'agent-finance', patch: { paused: true } })
      ).not.toThrow();
      expect(() =>
        channel.request.parse({ agentId: 'agent-finance', patch: { paused: false } })
      ).not.toThrow();
    });

    it('rejects an empty patch', () => {
      expect(() => channel.request.parse({ agentId: 'agent-finance', patch: {} })).toThrow();
    });

    it('rejects patching server-owned fields', () => {
      for (const patch of [
        { id: 'agent-forced' },
        { createdAt: '2026-07-22T00:00:00.000Z' },
        { updatedAt: '2026-07-22T00:00:00.000Z' },
      ]) {
        expect(() => channel.request.parse({ agentId: 'agent-finance', patch })).toThrow();
      }
    });

    it('enforces the same tight bounds inside a patch', () => {
      expect(() =>
        channel.request.parse({ agentId: 'agent-finance', patch: { name: 'n'.repeat(61) } })
      ).toThrow();
      expect(() =>
        channel.request.parse({ agentId: 'agent-finance', patch: { persona: 'p'.repeat(2_001) } })
      ).toThrow();
    });

    it('returns the updated agent on success', () => {
      expect(() =>
        channel.response.parse(ok({ agent: { ...validAgent, paused: true } }))
      ).not.toThrow();
    });

    it('returns a conflict envelope on a stale write', () => {
      expect(() =>
        channel.response.parse({ ok: false, error: createPublicError('conflict') })
      ).not.toThrow();
    });
  });
});

describe('models key isolation', () => {
  it('only connectProvider accepts a key field on its request', () => {
    const keyBearing = { key: 'sk-ant-a-plaintext-secret-value-123456' };

    expect(() =>
      models.connectProvider.request.parse({
        providerId: 'anthropic',
        accountLabel: 'Work',
        ...keyBearing,
      })
    ).not.toThrow();

    // No other channel with a request object may carry a key.
    expect(() =>
      models.disconnectProvider.request.parse({ connectionId: 'conn-1', ...keyBearing })
    ).toThrow();
    expect(() =>
      models.testConnection.request.parse({ connectionId: 'conn-1', ...keyBearing })
    ).toThrow();
    expect(() =>
      models.listLocalModels.request.parse({ connectionId: 'conn-1', ...keyBearing })
    ).toThrow();
  });
});

it('provider-connect cancellation is handle-only and key tests distinguish refusal from reachability', () => {
  expect(
    channelMap.models.cancelProviderConnect.request.parse({ attemptId: 'connect-one' })
  ).toEqual({ attemptId: 'connect-one' });
  expect(() =>
    channelMap.models.cancelProviderConnect.request.parse({
      attemptId: 'connect-one',
      key: 'synthetic-secret',
    })
  ).toThrow();
  for (const outcome of ['cancelled', 'committed', 'failed'])
    expect(
      channelMap.models.cancelProviderConnect.response.parse({ ok: true, value: { outcome } })
    ).toMatchObject({ ok: true, value: { outcome } });
  for (const outcome of ['refused', 'unreachable'])
    expect(
      channelMap.models.testConnection.response.parse({
        ok: true,
        value: { status: 'error', outcome },
      })
    ).toMatchObject({ ok: true, value: { status: 'error', outcome } });
});
