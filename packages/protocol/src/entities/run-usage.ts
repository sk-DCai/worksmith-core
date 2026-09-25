import { z } from 'zod';
import { withSerializedByteCap } from '../runtime/limits.js';
import { runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { idSchema, isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/**
 * The cost line of a run (L2-2u reads it, L2-2 writes it): every model step's
 * token split, latency, cache outcome and cost, and a per-run summary.
 *
 * "not-reported" is a VALUE, distinct from zero: the route said nothing, so
 * the UI shows a dash, never 0 or $0. Cache causes use the same vocabulary as
 * the evaluation contract's step records (apps/desktop/e2e/eval/contract.ts
 * `cacheBreakSchema`, L0-4), so the eval runner maps one to the other 1:1.
 */

/** A count the route reported, or "not-reported" when it said nothing. */
export const reportedCountSchema = z.union([
  nonnegativeSafeIntegerSchema,
  z.literal('not-reported'),
]);
export type ReportedCount = z.infer<typeof reportedCountSchema>;

/** One step's (or a run's) tokens, split the way providers bill them. */
export const runUsageTokensSchema = z
  .object({
    /** Input tokens read at the full rate (neither read from nor written to the cache). */
    uncached: reportedCountSchema,
    cacheRead: reportedCountSchema,
    cacheWrite: reportedCountSchema,
    output: reportedCountSchema,
    /** Reasoning tokens, a part of output some routes report separately. */
    reasoning: reportedCountSchema,
  })
  .strict();
export type RunUsageTokens = z.infer<typeof runUsageTokensSchema>;

/**
 * Whether a price is known: `confirmed` from a dated price table,
 * `unconfirmed` for a route whose rates are not yet confirmed (L2-1's
 * catalogue marks them), `not-reported` when there is nothing to price.
 */
export const priceStatusSchema = z.enum(['confirmed', 'unconfirmed', 'not-reported']);
export type PriceStatus = z.infer<typeof priceStatusSchema>;

/**
 * A cost in microcents (1 USD = 100,000,000). A confirmed price always has an
 * amount and a not-reported one never does; an unconfirmed price has an
 * estimate, or null when even the rate is unknown (CL-072).
 */
export const runUsageCostSchema = z
  .object({
    microcents: nonnegativeSafeIntegerSchema.nullable(),
    priceStatus: priceStatusSchema,
    reportedByRouteMicrocents: nonnegativeSafeIntegerSchema.optional(),
  })
  .strict()
  .superRefine((cost, ctx) => {
    if (cost.priceStatus === 'confirmed' && cost.microcents === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['microcents'],
        message: 'a confirmed price has an amount',
      });
    }
    if (cost.priceStatus === 'not-reported' && cost.microcents !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['microcents'],
        message: 'a not-reported price has no amount',
      });
    }
  });
export type RunUsageCost = z.infer<typeof runUsageCostSchema>;

/**
 * Why a step's cached prefix changed against its observed predecessor
 * (L2-2@v1.1). `appended` is normal growth (the history starts with the
 * predecessor's prefix), NOT a break; `history-rewritten` names the first
 * differing message; `fragment-changed` names the first changed layer
 * fragment (an instructions fragment such as "rules", or "tools", or
 * "instructions (opaque)" for a builder without fragment data);
 * `provider-side-miss` means every local hash matched but cache reads were 0
 * (cause unknown); `not-reported` means the hashes needed to tell were not
 * recorded.
 */
export const cacheCauseSchema = z.discriminatedUnion('cause', [
  z.object({ cause: z.literal('appended') }).strict(),
  z
    .object({ cause: z.literal('history-rewritten'), atMessage: nonnegativeSafeIntegerSchema })
    .strict(),
  z
    .object({
      cause: z.literal('fragment-changed'),
      fragment: z.string().min(1).max(120).optional(),
    })
    .strict(),
  z.object({ cause: z.literal('provider-side-miss') }).strict(),
  z.object({ cause: z.literal('not-reported') }).strict(),
]);
export type CacheCause = z.infer<typeof cacheCauseSchema>;

/** The causes that count as a cache break (everything but normal growth). */
export const CACHE_BREAK_CAUSES = [
  'history-rewritten',
  'fragment-changed',
  'provider-side-miss',
  'not-reported',
] as const;
export type CacheBreakCause = (typeof CACHE_BREAK_CAUSES)[number];

/**
 * A step's cache outcome. `hit` is true when cache reads are above 0, false at
 * 0, and null when cache reads are not reported. `cause` is null when the
 * step has no observed predecessor to compare with (the first step of a
 * conversation on its model).
 */
export const runUsageCacheSchema = z
  .object({
    hit: z.boolean().nullable(),
    cause: cacheCauseSchema.nullable(),
    /** Derived from the stable instruction/tool bytes observed at dispatch. */
    stablePrefixHash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .optional(),
  })
  .strict();
export type RunUsageCache = z.infer<typeof runUsageCacheSchema>;

/**
 * The comparison predecessor, OBSERVED (never a cause): the latest dispatch in
 * the same conversation with the same provider and model that finished before
 * this one started. Provider cache placement and expiry stay unknown.
 */
export const observedPredecessorSchema = z
  .object({ stepOrAttemptId: idSchema, elapsedMs: nonnegativeSafeIntegerSchema })
  .strict();
export type ObservedPredecessor = z.infer<typeof observedPredecessorSchema>;

export const RUN_USAGE_LIMITS = {
  steps: 10_000,
  changedFragments: 64,
} as const;

export const runUsageStepSchema = z
  .object({
    /** The model step (or attempt) this row describes. */
    stepId: idSchema,
    /** 0-based order of the step within the run. */
    index: nonnegativeSafeIntegerSchema,
    startedAt: isoTimestampSchema,
    modelId: z.string().min(1).max(200),
    /** Optional for older usage records; new steps identify the route. */
    providerId: runtimeProviderIdSchema.optional(),
    tokens: runUsageTokensSchema,
    latencyMs: nonnegativeSafeIntegerSchema,
    /** Milliseconds since the previous step of the same run ended; null for the run's first step. */
    sameRunGapMs: nonnegativeSafeIntegerSchema.nullable(),
    predecessor: observedPredecessorSchema.nullable(),
    cost: runUsageCostSchema,
    cache: runUsageCacheSchema,
    /** Every layer fragment whose hash differs from the predecessor's, in layer order. */
    changedFragments: z.array(z.string().min(1).max(120)).max(RUN_USAGE_LIMITS.changedFragments),
  })
  .strict()
  .superRefine((step, ctx) => {
    const reads = step.tokens.cacheRead;
    const expected = reads === 'not-reported' ? null : reads > 0;
    if (step.cache.hit !== expected) {
      ctx.addIssue({
        code: 'custom',
        path: ['cache', 'hit'],
        message: 'hit must be cacheRead > 0, or null when cacheRead is not reported',
      });
    }
    if (step.predecessor === null && step.cache.cause !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['cache', 'cause'],
        message: 'a step with no predecessor has no cause',
      });
    }
  });
export type RunUsageStep = z.infer<typeof runUsageStepSchema>;

export const runCacheWarningSchema = z
  .object({
    kind: z.literal('route-cache-misses'),
    hitRate: z.number().min(0).max(1),
    observations: z.literal(10),
  })
  .strict();
export type RunCacheWarning = z.infer<typeof runCacheWarningSchema>;

/** Newest ten usable observations within one unchanged route, prefix and history segment. */
export function runCacheWarning(steps: readonly RunUsageStep[]): RunCacheWarning | undefined {
  const newest = steps.at(-1);
  const hash = newest?.cache.stablePrefixHash;
  const provider = newest?.providerId;
  if (newest === undefined || hash === undefined || provider === undefined) return undefined;
  let observations = 0;
  let reads = 0;
  let inputs = 0;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (
      step === undefined ||
      step.providerId !== provider ||
      step.modelId !== newest.modelId ||
      step.cache.stablePrefixHash !== hash
    )
      break;
    const { uncached, cacheRead, cacheWrite } = step.tokens;
    if (
      typeof uncached === 'number' &&
      typeof cacheRead === 'number' &&
      typeof cacheWrite === 'number'
    ) {
      const input = uncached + cacheRead + cacheWrite;
      if (input > 0 && Number.isSafeInteger(input)) {
        if (!Number.isSafeInteger(inputs + input) || !Number.isSafeInteger(reads + cacheRead))
          return undefined;
        inputs += input;
        reads += cacheRead;
        observations += 1;
        if (observations === 10) {
          const hitRate = reads / inputs;
          return hitRate < 0.5
            ? { kind: 'route-cache-misses', hitRate, observations: 10 }
            : undefined;
        }
      }
    }
    if (step.cache.cause?.cause === 'history-rewritten') break;
  }
  return undefined;
}

export const runUsageSummarySchema = z
  .object({
    steps: nonnegativeSafeIntegerSchema,
    /** Each field sums the steps that reported it; not-reported when none did. */
    totals: runUsageTokensSchema,
    /** Steps with at least one token field not reported (the totals are a floor when above 0). */
    stepsNotFullyReported: nonnegativeSafeIntegerSchema,
    /**
     * cacheRead / (uncached + cacheRead + cacheWrite), over the steps that
     * report all three input fields: the share of input tokens served from the
     * cache. not-reported when no step reports them or they sum to 0.
     */
    hitRate: z.union([z.number().min(0).max(1), z.literal('not-reported')]),
    /** Steps that wrote to the cache (cacheWrite above 0). */
    cacheWrites: nonnegativeSafeIntegerSchema,
    /** Breaks by cause; `appended` is normal growth and is not counted. */
    breaks: z
      .object({
        'history-rewritten': nonnegativeSafeIntegerSchema,
        'fragment-changed': nonnegativeSafeIntegerSchema,
        'provider-side-miss': nonnegativeSafeIntegerSchema,
        'not-reported': nonnegativeSafeIntegerSchema,
      })
      .strict(),
    /**
     * The known amounts summed, a floor when any step has no amount; null when
     * no step has one (and for a run with no steps). Its status is the weakest
     * step's: not-reported if any step is (or the run has no steps), else
     * unconfirmed if any step is, else confirmed.
     */
    cost: z
      .object({
        microcents: nonnegativeSafeIntegerSchema.nullable(),
        priceStatus: priceStatusSchema,
        reportedByRouteMicrocents: nonnegativeSafeIntegerSchema.optional(),
      })
      .strict()
      .refine((cost) => cost.priceStatus !== 'confirmed' || cost.microcents !== null, {
        message: 'a confirmed cost has an amount',
        path: ['microcents'],
      }),
    /** Steps with no amount: not reported, or an unconfirmed price whose rate is unknown. */
    unpricedSteps: nonnegativeSafeIntegerSchema,
    /** Last ten usable observations missed the stable prefix cache by token share. */
    cacheWarning: runCacheWarningSchema.optional(),
  })
  .strict();
export type RunUsageSummary = z.infer<typeof runUsageSummarySchema>;

/** A run's cost line: its steps in order and their summary, which must equal `summarizeRunUsage(steps)`. */
export const runUsageSchema = z
  .object({
    runId: idSchema,
    steps: z.array(runUsageStepSchema).max(RUN_USAGE_LIMITS.steps),
    summary: runUsageSummarySchema,
  })
  .strict()
  .refine(
    (usage) => JSON.stringify(usage.summary) === JSON.stringify(summarizeRunUsage(usage.steps)),
    {
      message: 'summary must equal summarizeRunUsage(steps)',
      path: ['summary'],
    }
  );
export type RunUsage = z.infer<typeof runUsageSchema>;

export const RUN_USAGE_PAGE_LIMITS = {
  steps: 1_000,
  bytes: 262_144,
} as const;

/**
 * An ordinal page of immutable completed steps, with the summary of ALL
 * completed steps at read time. Keep the newest page's summary as a run grows.
 * fromIndex/nextCursor count completed rows, not model step indexes (which
 * retries can share). A partial page is deliberately not a RunUsage.
 */
export const runUsagePageSchema = withSerializedByteCap(
  z
    .object({
      runId: idSchema,
      summary: runUsageSummarySchema,
      fromIndex: nonnegativeSafeIntegerSchema,
      steps: z.array(runUsageStepSchema).max(RUN_USAGE_PAGE_LIMITS.steps),
      nextCursor: nonnegativeSafeIntegerSchema.nullable(),
    })
    .strict()
    .superRefine((page, ctx) => {
      if (page.steps.length === 0 && page.summary.steps !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps'],
          message: 'only an empty run has an empty usage page',
        });
      }
      const end = page.fromIndex + page.steps.length;
      if (end > page.summary.steps) {
        ctx.addIssue({
          code: 'custom',
          path: ['fromIndex'],
          message: 'usage page is outside the completed steps',
        });
      }
      const nextCursor = end < page.summary.steps ? end : null;
      if (page.nextCursor !== nextCursor) {
        ctx.addIssue({
          code: 'custom',
          path: ['nextCursor'],
          message: 'nextCursor must follow the page, or be null at the end',
        });
      }
    }),
  RUN_USAGE_PAGE_LIMITS.bytes,
  'Run-usage page'
);
export type RunUsagePage = z.infer<typeof runUsagePageSchema>;

const TOKEN_FIELDS = ['uncached', 'cacheRead', 'cacheWrite', 'output', 'reasoning'] as const;
const count = (value: ReportedCount) => (value === 'not-reported' ? undefined : value);

/**
 * The per-run summary of a run's steps: the one definition of every run-level
 * number, shared by the writer (L2-2) and the UI (L2-2u).
 */
export function summarizeRunUsage(steps: readonly RunUsageStep[]): RunUsageSummary {
  const total = (field: (typeof TOKEN_FIELDS)[number]): ReportedCount => {
    const reported = steps
      .map((step) => count(step.tokens[field]))
      .filter((value) => value !== undefined);
    return reported.length === 0 ? 'not-reported' : reported.reduce((sum, value) => sum + value, 0);
  };
  let read = 0;
  let input = 0;
  for (const { tokens } of steps) {
    const uncached = count(tokens.uncached);
    const cacheRead = count(tokens.cacheRead);
    const cacheWrite = count(tokens.cacheWrite);
    if (uncached === undefined || cacheRead === undefined || cacheWrite === undefined) continue;
    read += cacheRead;
    input += uncached + cacheRead + cacheWrite;
  }
  const breaks = {
    'history-rewritten': 0,
    'fragment-changed': 0,
    'provider-side-miss': 0,
    'not-reported': 0,
  };
  for (const step of steps) {
    const cause = step.cache.cause?.cause;
    if (cause !== undefined && cause !== 'appended') breaks[cause] += 1;
  }
  const priced = steps.filter((step) => step.cost.microcents !== null);
  const unpricedSteps = steps.length - priced.length;
  const microcents = priced.reduce((sum, step) => sum + (step.cost.microcents ?? 0), 0);
  const status = (priceStatus: PriceStatus) =>
    steps.some((step) => step.cost.priceStatus === priceStatus);
  const priceStatus: PriceStatus =
    steps.length === 0 || status('not-reported')
      ? 'not-reported'
      : status('unconfirmed')
        ? 'unconfirmed'
        : 'confirmed';
  const cacheWarning = runCacheWarning(steps);
  const routeCosts = steps.map((step) => step.cost.reportedByRouteMicrocents);
  const routeCostSum = routeCosts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const reportedByRouteMicrocents =
    steps.length > 0 &&
    routeCosts.every((value) => value !== undefined) &&
    Number.isSafeInteger(routeCostSum)
      ? routeCostSum
      : undefined;
  return {
    steps: steps.length,
    totals: {
      uncached: total('uncached'),
      cacheRead: total('cacheRead'),
      cacheWrite: total('cacheWrite'),
      output: total('output'),
      reasoning: total('reasoning'),
    },
    stepsNotFullyReported: steps.filter((step) =>
      TOKEN_FIELDS.some((field) => step.tokens[field] === 'not-reported')
    ).length,
    hitRate: input === 0 ? 'not-reported' : read / input,
    cacheWrites: steps.filter((step) => (count(step.tokens.cacheWrite) ?? 0) > 0).length,
    breaks,
    cost: {
      microcents: priced.length === 0 ? null : microcents,
      priceStatus,
      ...(reportedByRouteMicrocents === undefined ? {} : { reportedByRouteMicrocents }),
    },
    unpricedSteps,
    ...(cacheWarning === undefined ? {} : { cacheWarning }),
  };
}
