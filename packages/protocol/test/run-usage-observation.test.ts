import { describe, expect, it } from 'vitest';
import {
  modelUsageObservationSchema,
  usageComparisonSchema,
  usageFragmentsSchema,
  usageHistorySchema,
} from '../src/entities/run-usage-observation.js';

const hash = `sha256:${'a'.repeat(64)}`;
const dispatch = {
  phase: 'dispatch',
  startedAt: '2026-09-24T00:00:00.000Z',
  fragments: [{ name: 'rules', hash }],
  historyHashes: [hash],
  historyPrefixHash: hash,
};

describe('usage persistence metadata schemas', () => {
  it('accepts content-free dispatch metadata and refuses extra raw-content fields at every object', () => {
    expect(modelUsageObservationSchema.parse(dispatch)).toEqual(dispatch);
    expect(
      modelUsageObservationSchema.safeParse({ ...dispatch, prompt: 'private content' }).success
    ).toBe(false);
    expect(
      modelUsageObservationSchema.safeParse({
        ...dispatch,
        fragments: [{ name: 'rules', hash, text: 'private content' }],
      }).success
    ).toBe(false);
    expect(
      modelUsageObservationSchema.safeParse({ ...dispatch, historyHashes: ['private content'] })
        .success
    ).toBe(false);
  });

  it('bounds fragment names and counts and validates every stored fingerprint', () => {
    const fragment = { name: 'x'.repeat(120), hash };
    expect(usageFragmentsSchema.parse(Array.from({ length: 32 }, () => fragment))).toHaveLength(32);
    for (const length of [33, 64]) {
      expect(usageFragmentsSchema.safeParse(Array.from({ length }, () => fragment)).success).toBe(
        false
      );
    }
    for (const name of ['', 'x'.repeat(121)]) {
      expect(usageFragmentsSchema.safeParse([{ ...fragment, name }]).success).toBe(false);
    }
    for (const invalid of [
      'a'.repeat(64),
      `sha256:${'A'.repeat(64)}`,
      `sha256:${'a'.repeat(63)}`,
    ]) {
      expect(usageFragmentsSchema.safeParse([{ name: 'rules', hash: invalid }]).success).toBe(
        false
      );
      expect(usageHistorySchema.safeParse([invalid]).success).toBe(false);
      expect(
        modelUsageObservationSchema.safeParse({ ...dispatch, historyPrefixHash: invalid }).success
      ).toBe(false);
      expect(
        modelUsageObservationSchema.safeParse({ ...dispatch, toolDefinitionHash: invalid }).success
      ).toBe(false);
    }
  });

  it('preserves reported zero separately from absent token fields and rejects count drift', () => {
    const finish = {
      phase: 'finish',
      finishedAt: '2026-09-24T00:00:01.000Z',
      usageReported: true,
      responseSucceeded: false,
      tokens: {
        uncached: 'not-reported',
        cacheRead: 0,
        cacheWrite: 'not-reported',
        output: 0,
        reasoning: 'not-reported',
      },
    };
    expect(modelUsageObservationSchema.parse(finish)).toEqual(finish);
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(
        modelUsageObservationSchema.safeParse({
          ...finish,
          tokens: { ...finish.tokens, cacheRead: invalid },
        }).success
      ).toBe(false);
    }
    expect(
      modelUsageObservationSchema.safeParse({ ...finish, tokens: { ...finish.tokens, total: 0 } })
        .success
    ).toBe(false);
    expect(
      modelUsageObservationSchema.safeParse({ ...finish, responseText: 'private' }).success
    ).toBe(false);
  });

  it('keeps comparisons strict and accepts only append/same or a nonnegative rewrite index', () => {
    for (const history of ['same', 'appended', 0, 3]) {
      expect(usageComparisonSchema.parse({ changedFragments: ['rules'], history })).toEqual({
        changedFragments: ['rules'],
        history,
      });
    }
    for (const history of [-1, 0.5, 'rewritten']) {
      expect(usageComparisonSchema.safeParse({ changedFragments: [], history }).success).toBe(
        false
      );
    }
    expect(
      usageComparisonSchema.safeParse({ changedFragments: [], history: 'same', raw: [] }).success
    ).toBe(false);
    expect(
      usageComparisonSchema.safeParse({
        changedFragments: Array(65).fill('rules'),
        history: 'same',
      }).success
    ).toBe(false);
  });
});
