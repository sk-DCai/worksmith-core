import { z } from 'zod';
import { runUsageTokensSchema } from './run-usage.js';

/** Persistence/validation schemas only; channels, handlers and renderers use RunUsage/Page instead. */
export const MODEL_USAGE_FRAGMENT_LIMIT = 32;
export const USAGE_FRAGMENT_NAME_MAX = 120;

// Two independently valid lists fit RunUsage's 64 changed names without loss.
const fingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const usageFragmentsSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(USAGE_FRAGMENT_NAME_MAX),
        hash: fingerprint,
      })
      .strict()
  )
  .max(MODEL_USAGE_FRAGMENT_LIMIT);
export const usageHistorySchema = z.array(fingerprint);
export const modelUsageObservationSchema = z
  .discriminatedUnion('phase', [
    z
      .object({
        phase: z.literal('dispatch'),
        startedAt: z.string(),
        fragments: usageFragmentsSchema,
        historyHashes: usageHistorySchema,
        historyPrefixHash: fingerprint,
        toolDefinitionHash: fingerprint.optional(),
      })
      .strict(),
    z
      .object({
        phase: z.literal('finish'),
        finishedAt: z.string(),
        tokens: runUsageTokensSchema,
        usageReported: z.boolean(),
        responseSucceeded: z.boolean(),
        routeReportedCostMicrocents: z.number().int().nonnegative().safe().optional(),
        cacheWrite1hTokens: z.number().int().nonnegative().safe().optional(),
        cacheWrite1hBasis: z.enum(['provider-usage', 'request-breakpoints']).optional(),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    if (
      value.phase === 'finish' &&
      value.cacheWrite1hBasis !== undefined &&
      value.cacheWrite1hTokens === undefined
    )
      ctx.addIssue({
        code: 'custom',
        path: ['cacheWrite1hBasis'],
        message: 'a one-hour write basis requires its count',
      });
    if (
      value.phase === 'finish' &&
      value.cacheWrite1hTokens !== undefined &&
      (typeof value.tokens.cacheWrite !== 'number' ||
        value.cacheWrite1hTokens > value.tokens.cacheWrite)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['cacheWrite1hTokens'],
        message: 'one-hour writes cannot exceed all cache writes',
      });
  });
export type ModelUsageObservationInput = z.infer<typeof modelUsageObservationSchema>;

/** Backward-compatible provenance envelope; old catalogue keys remain readable. */
export const priceProvenanceSchema = z
  .object({
    reportedCostMicrocents: z.number().int().nonnegative().safe().optional(),
    cacheWrite1hTokens: z.number().int().nonnegative().safe().optional(),
    cacheWrite1hBasis: z.enum(['provider-usage', 'request-breakpoints']).optional(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.cacheWrite1hBasis !== undefined && value.cacheWrite1hTokens === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['cacheWrite1hBasis'],
        message: 'a one-hour write basis requires its count',
      });
  });

export const usageComparisonSchema = z
  .object({
    changedFragments: z.array(z.string().min(1).max(USAGE_FRAGMENT_NAME_MAX)).max(64),
    history: z.union([z.literal('same'), z.literal('appended'), z.number().int().nonnegative()]),
  })
  .strict();
export type UsageComparison = z.infer<typeof usageComparisonSchema>;

export type UsageFragments = z.infer<typeof usageFragmentsSchema>;
