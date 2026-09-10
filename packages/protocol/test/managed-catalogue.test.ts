import { describe, expect, it } from 'vitest';
import { managedCatalogueSchema, tokenPriceSchema } from '../src/entities/managed-catalogue.js';

const rate = { base: '0.000003', tiers: null };
const model = {
  id: 'curated/model',
  name: 'Model',
  creator: 'creator',
  role: 'reasoning',
  capabilities: ['text', 'tools'],
  metadata: 'available',
  prices: [{ scope: 'global', input: rate, output: rate, cacheRead: null, cacheWrite: null }],
};
const catalogue = {
  version: 1,
  freshness: 'fresh',
  observedAt: '2026-09-10T00:00:00.000Z',
  checkedAt: '2026-09-10T00:00:00.000Z',
  routeStatus: 'unavailable',
  routeReason: 'managed_route_pending',
  defaultModelId: model.id,
  pricing: { currency: 'USD', unit: 'token', plannedMarkupPercent: 10, scope: 'global' },
  models: [model],
};

describe('managed catalogue public boundary', () => {
  it('accepts the explicit preview but cannot grant route readiness or include credentials', () => {
    expect(managedCatalogueSchema.safeParse(catalogue).success).toBe(true);
    expect(managedCatalogueSchema.safeParse({ ...catalogue, routeStatus: 'ready' }).success).toBe(
      false
    );
    expect(managedCatalogueSchema.safeParse({ ...catalogue, apiKey: 'not-allowed' }).success).toBe(
      false
    );
  });
  it('rejects inconsistent freshness, absent regional prices, ambiguous defaults and duplicate scopes', () => {
    for (const value of [
      { ...catalogue, observedAt: null },
      { ...catalogue, freshness: 'unavailable' },
      { ...catalogue, defaultModelId: 'missing' },
      { ...catalogue, models: [model, model] },
      { ...catalogue, pricing: { ...catalogue.pricing, scope: 'eu' } },
      { ...catalogue, models: [{ ...model, prices: [] }] },
      { ...catalogue, models: [{ ...model, metadata: 'unpriced' }] },
      { ...catalogue, models: [{ ...model, prices: [...model.prices, ...model.prices] }] },
    ])
      expect(managedCatalogueSchema.safeParse(value).success).toBe(false);
  });
  it('matches tier base rates exactly, including equivalent decimal spelling', () => {
    expect(
      tokenPriceSchema.safeParse({ base: '1.00', tiers: [{ cost: '1', min: 0 }] }).success
    ).toBe(true);
    expect(
      tokenPriceSchema.safeParse({ base: '1.000000000000000001', tiers: [{ cost: '1', min: 0 }] })
        .success
    ).toBe(false);
  });
});
