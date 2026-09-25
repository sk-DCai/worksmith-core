import { describe, expect, it } from 'vitest';
import {
  modelUsageObservationSchema,
  type RunUsageStep,
  runUsageSchema,
  runUsageStepSchema,
  summarizeRunUsage,
} from '../src/index.js';

it('accepts bounded optional route accounting and rejects impossible one-hour writes', () => {
  const base = {
    phase: 'finish',
    finishedAt: '2026-09-24T10:00:00.000Z',
    tokens: { uncached: 1, cacheRead: 2, cacheWrite: 3, output: 4, reasoning: 0 },
    usageReported: true,
    responseSucceeded: true,
  };
  expect(modelUsageObservationSchema.safeParse(base).success).toBe(true);
  expect(
    modelUsageObservationSchema.safeParse({
      ...base,
      routeReportedCostMicrocents: 230_000,
      cacheWrite1hTokens: 2,
      cacheWrite1hBasis: 'request-breakpoints',
    }).success
  ).toBe(true);
  expect(modelUsageObservationSchema.safeParse({ ...base, cacheWrite1hTokens: 4 }).success).toBe(
    false
  );
  expect(
    modelUsageObservationSchema.safeParse({ ...base, routeReportedCostMicrocents: -1 }).success
  ).toBe(false);
});

/** A step with every field reported; override what a test needs. */
const step = (index: number, overrides: Partial<RunUsageStep> = {}): RunUsageStep => ({
  stepId: `step-${index}`,
  index,
  startedAt: `2026-09-24T10:00:0${index}.000Z`,
  modelId: 'us.openai.gpt-6-sol',
  tokens: { uncached: 1_000, cacheRead: 3_000, cacheWrite: 0, output: 200, reasoning: 50 },
  latencyMs: 1_800,
  sameRunGapMs: index === 0 ? null : 400,
  predecessor: index === 0 ? null : { stepOrAttemptId: `step-${index - 1}`, elapsedMs: 400 },
  cost: { microcents: 250_000, priceStatus: 'confirmed' },
  cache: { hit: true, cause: index === 0 ? null : { cause: 'appended' } },
  changedFragments: [],
  ...overrides,
});

describe('run usage steps', () => {
  it('keeps OpenRouter reported cost beside the catalogue estimate', () => {
    const priced = step(1, {
      cost: {
        microcents: 250_000,
        priceStatus: 'confirmed',
        reportedByRouteMicrocents: 230_000,
      },
    });
    expect(runUsageStepSchema.safeParse(priced).success).toBe(true);
    expect(summarizeRunUsage([priced]).cost).toMatchObject({
      microcents: 250_000,
      reportedByRouteMicrocents: 230_000,
    });
  });

  it('parses a reported step and a step whose route reports nothing', () => {
    expect(runUsageStepSchema.safeParse(step(1)).success).toBe(true);
    const silent = step(0, {
      tokens: {
        uncached: 'not-reported',
        cacheRead: 'not-reported',
        cacheWrite: 'not-reported',
        output: 'not-reported',
        reasoning: 'not-reported',
      },
      cost: { microcents: null, priceStatus: 'not-reported' },
      cache: { hit: null, cause: null },
    });
    expect(runUsageStepSchema.safeParse(silent).success).toBe(true);
  });

  it('keeps not-reported apart from zero: hit follows cache reads, and a cost of 0 is not a missing price', () => {
    const miss = step(1, {
      tokens: { uncached: 4_000, cacheRead: 0, cacheWrite: 4_000, output: 10, reasoning: 0 },
      cache: { hit: false, cause: { cause: 'provider-side-miss' } },
    });
    expect(runUsageStepSchema.safeParse(miss).success).toBe(true);
    const wrongHit = runUsageStepSchema.safeParse({ ...miss, cache: { hit: true, cause: null } });
    expect(wrongHit.success).toBe(false);
    const nullCost = runUsageStepSchema.safeParse(
      step(1, { cost: { microcents: null, priceStatus: 'confirmed' } })
    );
    expect(nullCost.success).toBe(false);
    expect(
      runUsageStepSchema.safeParse(step(1, { cost: { microcents: 0, priceStatus: 'confirmed' } }))
        .success
    ).toBe(true);
  });

  it('names the cache causes in the eval vocabulary, and gives no cause without a predecessor', () => {
    const causes = [
      { cause: 'history-rewritten', atMessage: 4 },
      { cause: 'fragment-changed', fragment: 'clock' },
      { cause: 'not-reported' },
    ] as const;
    for (const cause of causes) {
      expect(runUsageStepSchema.safeParse(step(2, { cache: { hit: true, cause } })).success).toBe(
        true
      );
    }
    expect(
      runUsageStepSchema.safeParse(
        step(2, { cache: { hit: true, cause: { cause: 'expired' } } } as never)
      ).success
    ).toBe(false);
    expect(
      runUsageStepSchema.safeParse(step(0, { cache: { hit: true, cause: { cause: 'appended' } } }))
        .success
    ).toBe(false);
  });

  it('bounds changed fragment lists', () => {
    const many = Array.from({ length: 65 }, (_, index) => `fragment-${index}`);
    expect(runUsageStepSchema.safeParse(step(1, { changedFragments: many })).success).toBe(false);
  });
});

describe('run usage summary', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const lowShare = (index: number): RunUsageStep =>
    step(index, {
      providerId: 'openrouter',
      startedAt: new Date(Date.UTC(2026, 8, 24, 10, 0, index)).toISOString(),
      tokens: { uncached: 900, cacheRead: 100, cacheWrite: 0, output: 20, reasoning: 0 },
      cache: {
        hit: true,
        cause: index === 0 ? null : { cause: 'appended' },
        stablePrefixHash: hash,
      },
    });

  it('needs ten usable matching-prefix observations and uses token share, not hit-step count', () => {
    const steps = Array.from({ length: 10 }, (_, index) => lowShare(index));
    expect(summarizeRunUsage(steps.slice(0, 9)).cacheWarning).toBeUndefined();
    const summary = summarizeRunUsage(steps);
    expect(summary.cacheWarning).toEqual({
      kind: 'route-cache-misses',
      hitRate: 0.1,
      observations: 10,
    });
    expect(runUsageSchema.safeParse({ runId: 'run-1', steps, summary }).success).toBe(true);
    expect(
      runUsageSchema.safeParse({
        runId: 'run-1',
        steps,
        summary: {
          ...summary,
          cacheWarning: { kind: 'route-cache-misses', hitRate: 0.2, observations: 10 },
        },
      }).success
    ).toBe(false);
    const half = steps.map((entry) => ({
      ...entry,
      tokens: { ...entry.tokens, uncached: 100 },
    }));
    expect(summarizeRunUsage(half).cacheWarning).toBeUndefined();
  });

  it('skips unusable counts but resets on route, prefix, history rewrite or absent metadata', () => {
    const steps = Array.from({ length: 10 }, (_, index) => lowShare(index));
    const unusable = lowShare(10);
    unusable.tokens = { ...unusable.tokens, cacheWrite: 'not-reported' };
    expect(summarizeRunUsage([...steps, unusable]).cacheWarning?.hitRate).toBe(0.1);
    for (const kind of ['provider', 'model', 'hash', 'rewrite', 'absent-hash'] as const) {
      const reset = lowShare(10);
      reset.tokens = { ...reset.tokens, cacheWrite: 'not-reported' };
      if (kind === 'provider') reset.providerId = 'anthropic';
      if (kind === 'model') reset.modelId = 'another-model';
      if (kind === 'hash') reset.cache.stablePrefixHash = `sha256:${'b'.repeat(64)}`;
      if (kind === 'rewrite') reset.cache.cause = { cause: 'history-rewritten', atMessage: 0 };
      if (kind === 'absent-hash') delete reset.cache.stablePrefixHash;
      expect(summarizeRunUsage([...steps, reset, lowShare(11)]).cacheWarning).toBeUndefined();
    }
    expect(
      summarizeRunUsage(Array.from({ length: 10 }, (_, index) => step(index))).cacheWarning
    ).toBeUndefined();
  });

  it('sums reported fields, computes the hit rate over fully reported steps, and counts breaks without growth', () => {
    const steps = [
      step(0, {
        tokens: { uncached: 4_000, cacheRead: 0, cacheWrite: 4_000, output: 100, reasoning: 0 },
        cache: { hit: false, cause: null },
      }),
      step(1),
      step(2, {
        tokens: {
          uncached: 5_000,
          cacheRead: 0,
          cacheWrite: 'not-reported',
          output: 80,
          reasoning: 'not-reported',
        },
        cache: { hit: false, cause: { cause: 'fragment-changed', fragment: 'clock' } },
        changedFragments: ['clock'],
        cost: { microcents: 100_000, priceStatus: 'unconfirmed' },
      }),
    ];
    const summary = summarizeRunUsage(steps);
    expect(summary).toEqual({
      steps: 3,
      totals: { uncached: 10_000, cacheRead: 3_000, cacheWrite: 4_000, output: 380, reasoning: 50 },
      stepsNotFullyReported: 1,
      // (0 + 3000) / ((4000 + 0 + 4000) + (1000 + 3000 + 0)); step 2 lacks cacheWrite.
      hitRate: 3_000 / 12_000,
      cacheWrites: 1,
      breaks: {
        'history-rewritten': 0,
        'fragment-changed': 1,
        'provider-side-miss': 0,
        'not-reported': 0,
      },
      cost: { microcents: 600_000, priceStatus: 'unconfirmed' },
      unpricedSteps: 0,
    });
    expect(runUsageSchema.safeParse({ runId: 'run-1', steps, summary }).success).toBe(true);
  });

  it('reports a floor cost as not-reported, and nothing at all as a dash, never $0', () => {
    const unpriced = step(1, { cost: { microcents: null, priceStatus: 'not-reported' } });
    expect(summarizeRunUsage([step(0), unpriced]).cost).toEqual({
      microcents: 250_000,
      priceStatus: 'not-reported',
    });
    expect(summarizeRunUsage([unpriced]).cost).toEqual({
      microcents: null,
      priceStatus: 'not-reported',
    });
    expect(summarizeRunUsage([]).hitRate).toBe('not-reported');
  });

  it('lets an unconfirmed price have no amount, but never a confirmed one, and never an amount when not reported', () => {
    const cost = (
      microcents: number | null,
      priceStatus: 'confirmed' | 'unconfirmed' | 'not-reported'
    ) => runUsageStepSchema.safeParse(step(1, { cost: { microcents, priceStatus } })).success;
    expect(cost(null, 'unconfirmed')).toBe(true);
    expect(cost(90_000, 'unconfirmed')).toBe(true);
    expect(cost(null, 'confirmed')).toBe(false);
    expect(cost(90_000, 'not-reported')).toBe(false);
  });

  it('summarises a run with no steps as not reported throughout', () => {
    const summary = summarizeRunUsage([]);
    expect(summary).toEqual({
      steps: 0,
      totals: {
        uncached: 'not-reported',
        cacheRead: 'not-reported',
        cacheWrite: 'not-reported',
        output: 'not-reported',
        reasoning: 'not-reported',
      },
      stepsNotFullyReported: 0,
      hitRate: 'not-reported',
      cacheWrites: 0,
      breaks: {
        'history-rewritten': 0,
        'fragment-changed': 0,
        'provider-side-miss': 0,
        'not-reported': 0,
      },
      cost: { microcents: null, priceStatus: 'not-reported' },
      unpricedSteps: 0,
    });
    expect(runUsageSchema.safeParse({ runId: 'run-empty', steps: [], summary }).success).toBe(true);
  });

  it('keeps an estimate mixed with an unknown rate unconfirmed, summing the known amount as a floor', () => {
    const estimate = step(0, { cost: { microcents: 100_000, priceStatus: 'unconfirmed' } });
    const unknown = step(1, { cost: { microcents: null, priceStatus: 'unconfirmed' } });
    expect(summarizeRunUsage([estimate, unknown])).toMatchObject({
      cost: { microcents: 100_000, priceStatus: 'unconfirmed' },
      unpricedSteps: 1,
    });
    expect(summarizeRunUsage([unknown]).cost).toEqual({
      microcents: null,
      priceStatus: 'unconfirmed',
    });
  });

  it('lets not reported win a mixed run, and counts every step without an amount', () => {
    const steps = [
      step(0),
      step(1, { cost: { microcents: null, priceStatus: 'unconfirmed' } }),
      step(2, { cost: { microcents: null, priceStatus: 'not-reported' } }),
    ];
    const summary = summarizeRunUsage(steps);
    expect(summary).toMatchObject({
      cost: { microcents: 250_000, priceStatus: 'not-reported' },
      unpricedSteps: 2,
    });
    expect(runUsageSchema.safeParse({ runId: 'run-mixed', steps, summary }).success).toBe(true);
  });

  it('refuses a summary that does not match its steps', () => {
    const steps = [step(0), step(1)];
    const summary = { ...summarizeRunUsage(steps), cacheWrites: 5 };
    expect(runUsageSchema.safeParse({ runId: 'run-1', steps, summary }).success).toBe(false);
  });
});
