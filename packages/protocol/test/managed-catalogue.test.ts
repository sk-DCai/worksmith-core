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
  it('keeps v1 strict and represents v2 input-context price bands coherently', () => {
    const band = (first: string, second: string) => ({
      base: first,
      tiers: [
        { cost: first, min: 0, max: 272_000 },
        { cost: second, min: 272_000 },
      ],
    });
    const prices = [
      {
        scope: 'us',
        tierBasis: 'input-context-tokens',
        input: band('0.0000044', '0.0000088'),
        output: band('0.000022', '0.000033'),
        cacheRead: band('0.00000044', '0.00000088'),
        cacheWrite: band('0.0000055', '0.000011'),
      },
    ];
    const v2 = {
      ...catalogue,
      version: 2,
      pricing: { ...catalogue.pricing, scope: 'us' },
      models: [{ ...model, prices }],
    };
    expect(managedCatalogueSchema.safeParse(v2).success).toBe(true);
    expect(
      managedCatalogueSchema.safeParse({
        ...v2,
        pricing: { ...v2.pricing, plannedMarkupPercent: 0 },
      }).success
    ).toBe(true);
    expect(
      managedCatalogueSchema.safeParse({
        ...v2,
        pricing: { ...v2.pricing, plannedMarkupPercent: 1 },
      }).success
    ).toBe(false);
    expect(managedCatalogueSchema.safeParse({ ...catalogue, version: 2 }).success).toBe(true);
    expect(managedCatalogueSchema.safeParse({ ...v2, version: 1 }).success).toBe(false);
    expect(
      managedCatalogueSchema.safeParse({
        ...v2,
        models: [
          {
            ...model,
            prices: [
              {
                ...prices[0],
                output: band('0.000022', '0.000033'),
                input: {
                  base: '0.0000044',
                  tiers: [
                    { cost: '0.0000044', min: 0, max: 100 },
                    { cost: '0.0000088', min: 100 },
                  ],
                },
              },
            ],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      managedCatalogueSchema.safeParse({
        ...v2,
        models: [
          {
            ...model,
            prices: [{ ...prices[0], cacheRead: { base: '0.1', tiers: null } }],
          },
        ],
      }).success
    ).toBe(false);
  });
  it('carries an overdue price recheck only as a named, dated, additive marker', () => {
    const due = (price: string) => ({ price, recheckAfter: '2026-10-16T00:00:00.000Z' });
    expect(
      managedCatalogueSchema.safeParse({ ...catalogue, pricingRecheckDue: [due('display')] })
        .success
    ).toBe(true);
    expect(
      managedCatalogueSchema.safeParse({
        ...catalogue,
        pricingRecheckDue: [due('display'), due('route')],
      }).success
    ).toBe(true);
    for (const pricingRecheckDue of [
      [],
      // Two reviewed prices exist, so a third entry is a malformed payload, not a new price.
      [due('display'), due('route'), due('display')],
      [due('bedrock')],
      [{ price: 'display', recheckAfter: 'soon' }],
      [{ ...due('display'), rate: '0.000002' }],
    ])
      expect(managedCatalogueSchema.safeParse({ ...catalogue, pricingRecheckDue }).success).toBe(
        false
      );
  });
});
