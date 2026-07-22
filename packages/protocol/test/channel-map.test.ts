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
  it('declares the seven model-management channels', () => {
    expect(Object.keys(models).sort()).toEqual(
      [
        'connectProvider',
        'disconnectProvider',
        'listCatalog',
        'listConnections',
        'listLocalModels',
        'listProviders',
        'testConnection',
      ].sort()
    );
  });

  it('every channel is a plain invoke channel', () => {
    for (const channel of Object.values(models)) {
      expect(channel.kind).toBe('invoke');
    }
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
