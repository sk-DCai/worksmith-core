import { describe, expect, it } from 'vitest';
import {
  channelMap,
  RUN_USAGE_PAGE_LIMITS,
  type RunUsageStep,
  runUsagePageSchema,
  runUsageSchema,
  summarizeRunUsage,
  utf8ByteLength,
} from '../src/index.js';

const step: RunUsageStep = {
  stepId: 'attempt-1',
  index: 0,
  startedAt: '2026-09-24T00:00:00.000Z',
  modelId: 'model',
  tokens: { uncached: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 'not-reported' },
  latencyMs: 1,
  sameRunGapMs: null,
  predecessor: null,
  cost: { microcents: 1, priceStatus: 'unconfirmed' },
  cache: { hit: false, cause: null },
  changedFragments: [],
};
const all = [step, { ...step, stepId: 'attempt-2' }];
const page = {
  runId: 'run-1',
  summary: summarizeRunUsage(all),
  fromIndex: 0,
  steps: [step],
  nextCursor: 1,
};

describe('run usage pages', () => {
  it('keeps the full-run summary on a partial page without treating the page as a RunUsage', () => {
    expect(runUsagePageSchema.parse(page)).toEqual(page);
    expect(
      runUsageSchema.safeParse({ runId: page.runId, summary: page.summary, steps: page.steps })
        .success
    ).toBe(false);
    expect(
      channelMap.agent.getRunUsage.response.parse({ ok: true, value: { usage: page } })
    ).toEqual({ ok: true, value: { usage: page } });
    expect(
      runUsagePageSchema.parse({ ...page, fromIndex: 1, steps: [all[1]], nextCursor: null })
    ).toMatchObject({ fromIndex: 1, nextCursor: null });
  });

  it('requires a contiguous cursor, valid range, strict shape and a nonempty nonterminal page', () => {
    for (const invalid of [
      { ...page, nextCursor: null },
      { ...page, nextCursor: 2 },
      { ...page, fromIndex: -1 },
      { ...page, fromIndex: 0.5 },
      { ...page, fromIndex: 2, nextCursor: null },
      { ...page, steps: [], nextCursor: 0 },
      { ...page, private: true },
    ])
      expect(runUsagePageSchema.safeParse(invalid).success).toBe(false);
    const empty = {
      runId: 'run-1',
      summary: summarizeRunUsage([]),
      fromIndex: 0,
      steps: [],
      nextCursor: null,
    };
    expect(runUsagePageSchema.parse(empty)).toEqual(empty);
    expect(runUsagePageSchema.safeParse({ ...empty, fromIndex: 1 }).success).toBe(false);
    expect(runUsagePageSchema.safeParse({ ...empty, nextCursor: 0 }).success).toBe(false);
  });

  it('enforces both step count and UTF-8 byte ceilings', () => {
    const tooMany = Array.from({ length: RUN_USAGE_PAGE_LIMITS.steps + 1 }, (_, index) => ({
      ...step,
      stepId: `step-${index}`,
    }));
    expect(
      runUsagePageSchema.safeParse({
        ...page,
        steps: tooMany,
        summary: summarizeRunUsage(tooMany),
        nextCursor: null,
      }).success
    ).toBe(false);
    const large = {
      ...step,
      modelId: '界'.repeat(200),
      changedFragments: Array.from({ length: 64 }, () => '界'.repeat(120)),
    };
    const largeSteps = Array.from({ length: 20 }, (_, index) => ({
      ...large,
      stepId: `step-${index}`,
    }));
    const oversized = {
      ...page,
      steps: largeSteps,
      summary: summarizeRunUsage(largeSteps),
      nextCursor: null,
    };
    expect(utf8ByteLength(JSON.stringify(oversized))).toBeGreaterThan(RUN_USAGE_PAGE_LIMITS.bytes);
    expect(runUsagePageSchema.safeParse(oversized).success).toBe(false);
    expect(
      runUsagePageSchema.parse({
        ...page,
        steps: [large],
        summary: summarizeRunUsage([large]),
        nextCursor: null,
      }).steps
    ).toHaveLength(1);
  });

  it('accepts only the strict run ID and optional nonnegative safe-integer cursor request', () => {
    const request = channelMap.agent.getRunUsage.request;
    expect(request.parse({ runId: 'run-1' })).toEqual({ runId: 'run-1' });
    expect(request.parse({ runId: 'run-1', cursor: 2 })).toEqual({ runId: 'run-1', cursor: 2 });
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
      expect(request.safeParse({ runId: 'run-1', cursor: invalid }).success).toBe(false);
    }
    expect(request.safeParse({ runId: 'run-1', cursor: 0, private: true }).success).toBe(false);
  });
});
