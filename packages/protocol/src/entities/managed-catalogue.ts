import { z } from 'zod';
import { isoTimestampSchema } from './common.js';
import { managedKindCatalogueSchema } from './managed-kinds.js';

/** USD per token, kept decimal throughout; never infer a missing price as zero. */
export const tokenRateSchema = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,18})?$/u);
export const tokenPriceTierSchema = z
  .object({
    cost: tokenRateSchema,
    min: z.number().int().nonnegative().safe(),
    max: z.number().int().positive().safe().optional(),
  })
  .strict();
export const tokenPriceSchema = z
  .object({
    base: tokenRateSchema,
    tiers: z.array(tokenPriceTierSchema).min(1).max(16).nullable(),
  })
  .strict()
  .superRefine(({ base, tiers }, ctx) => {
    if (tiers === null) return;
    if (
      tiers[0]?.cost.replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '') !==
        base.replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '') ||
      tiers[0]?.min !== 0 ||
      tiers.some(
        (tier, i) =>
          (tier.max !== undefined && tier.max <= tier.min) ||
          (i < tiers.length - 1 ? tier.max !== tiers[i + 1]?.min : tier.max !== undefined)
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Prices require contiguous, complete tiers matching the base rate',
      });
    }
  });
export const tokenPriceScopeSchema = z
  .object({
    /** Global means no regional restriction. Regional scope is never silently substituted. */
    scope: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
    input: tokenPriceSchema,
    output: tokenPriceSchema,
    cacheRead: tokenPriceSchema.nullable(),
    cacheWrite: tokenPriceSchema.nullable(),
    /** When present, every rate band is selected from total input-context tokens. */
    tierBasis: z.literal('input-context-tokens').optional(),
  })
  .strict()
  .superRefine((scope, ctx) => {
    if (scope.tierBasis === undefined) return;
    const rates = [scope.input, scope.output, scope.cacheRead, scope.cacheWrite].filter(
      (rate): rate is z.infer<typeof tokenPriceSchema> => rate !== null
    );
    if (rates.some((rate) => rate.tiers === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Input-context pricing requires tiers for every non-null rate',
      });
      return;
    }
    const boundaries = JSON.stringify(rates[0]?.tiers?.map(({ min, max }) => ({ min, max })));
    if (
      rates.some(
        (rate) => JSON.stringify(rate.tiers?.map(({ min, max }) => ({ min, max }))) !== boundaries
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Input-context pricing requires shared tier boundaries',
      });
  });
export const managedCatalogueModelSchema = z
  .object({
    id: z.string().min(1).max(160),
    name: z.string().min(1).max(160),
    creator: z.string().min(1).max(64),
    role: z.enum(['reasoning', 'fast']),
    capabilities: z.array(z.enum(['text', 'tools'])).max(2),
    metadata: z.enum(['available', 'missing', 'unsupported', 'unpriced']),
    prices: z.array(tokenPriceScopeSchema).max(16),
  })
  .strict()
  .superRefine((model, ctx) => {
    const scopes = model.prices.map((price) => price.scope);
    if (
      new Set(scopes).size !== scopes.length ||
      (model.metadata === 'available'
        ? model.prices.length === 0 ||
          !model.capabilities.includes('text') ||
          !model.capabilities.includes('tools')
        : model.prices.length !== 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Inconsistent model prices or capabilities',
      });
    }
  });
/** Read-only catalogue; does not confer dispatch authority or introduce a provider registry. */
export const managedCatalogueSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    freshness: z.enum(['fresh', 'stale', 'unavailable']),
    observedAt: isoTimestampSchema.nullable(),
    checkedAt: isoTimestampSchema,
    routeStatus: z.enum(['unavailable', 'configured']),
    /** M05/M06 must integrate and validate dispatch before readiness changes. */
    routeReason: z.literal('managed_route_pending').nullable(),
    defaultModelId: z.string().max(160).nullable(),
    pricing: z
      .object({
        currency: z.literal('USD'),
        unit: z.literal('token'),
        plannedMarkupPercent: z.union([z.literal(0), z.literal(10)]),
        scope: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u),
      })
      .strict(),
    models: z.array(managedCatalogueModelSchema).max(128),
    kinds: z.array(managedKindCatalogueSchema).length(6).optional(),
    /**
     * Present only when a reviewed price is overdue for its recheck: `display` is
     * the shown list price, `route` the service's private route cost. Prices
     * stay listed and readiness stays ready; this is a staleness signal, not a
     * withdrawal.
     */
    pricingRecheckDue: z
      .array(
        z.object({ price: z.enum(['display', 'route']), recheckAfter: isoTimestampSchema }).strict()
      )
      .min(1)
      .max(2)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.models.map((model) => model.id);
    if (
      (value.version === 3 ? value.kinds === undefined : value.kinds !== undefined) ||
      (value.kinds && new Set(value.kinds.map((row) => row.kind)).size !== 6) ||
      (value.version === 1 &&
        value.models.some((model) =>
          model.prices.some((price) => price.tierBasis !== undefined)
        )) ||
      (value.routeStatus === 'configured'
        ? value.routeReason !== null
        : value.routeReason !== 'managed_route_pending') ||
      new Set(ids).size !== ids.length ||
      (value.freshness === 'unavailable'
        ? value.observedAt !== null || value.defaultModelId !== null
        : value.observedAt === null) ||
      value.models.some(
        (model) =>
          model.metadata === 'available' &&
          !model.prices.some((price) => price.scope === value.pricing.scope)
      ) ||
      (value.defaultModelId !== null &&
        !value.models.some(
          (model) => model.id === value.defaultModelId && model.metadata === 'available'
        ))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid catalogue default or duplicate model',
      });
    }
  });
export type TokenPrice = z.infer<typeof tokenPriceSchema>;
export type TokenPriceScope = z.infer<typeof tokenPriceScopeSchema>;
export type ManagedCatalogueModel = z.infer<typeof managedCatalogueModelSchema>;
export type ManagedCatalogue = z.infer<typeof managedCatalogueSchema>;
