import { z } from 'zod';
import { runUsageTokensSchema } from './run-usage.js';

/** Persistence/validation schemas only; channels, handlers and renderers use RunUsage/Page instead. */
export const MODEL_USAGE_FRAGMENT_LIMIT = 32;

// Two independently valid lists fit RunUsage's 64 changed names without loss.
const fingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const usageFragmentsSchema = z
  .array(
    z
      .object({
        name: z.string().min(1).max(120),
        hash: fingerprint,
      })
      .strict()
  )
  .max(MODEL_USAGE_FRAGMENT_LIMIT);
export const usageHistorySchema = z.array(fingerprint);
export const modelUsageObservationSchema = z.discriminatedUnion('phase', [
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
    })
    .strict(),
]);
export type ModelUsageObservationInput = z.infer<typeof modelUsageObservationSchema>;

export const usageComparisonSchema = z
  .object({
    changedFragments: z.array(z.string().min(1).max(120)).max(64),
    history: z.union([z.literal('same'), z.literal('appended'), z.number().int().nonnegative()]),
  })
  .strict();
export type UsageComparison = z.infer<typeof usageComparisonSchema>;

export type UsageFragments = z.infer<typeof usageFragmentsSchema>;
