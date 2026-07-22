import { describe, expect, it } from 'vitest';

import {
  DURABLE_BUDGET_CHARS,
  EVIDENCE_BUDGET_CHARS,
  type EvidenceCandidate,
  type FusedCandidate,
  LAST_CONFIRMED_WEIGHT,
  MAX_PER_SOURCE_CONVERSATION,
  MEMORY_TYPE_WEIGHT,
  SUPERSESSION_TERMINAL_WEIGHT,
  selectEvidenceCandidates,
  selectWeightedCandidates,
  weightCandidate,
} from '../weight-and-budget.js';

const NOW = 1_000_000_000;

function candidate(overrides: Partial<FusedCandidate> = {}): FusedCandidate {
  return {
    id: 'm-1',
    content: 'The fiscal year starts in July',
    type: 'fact',
    pinnedByUser: false,
    rrfScore: 1,
    sourceConversationId: 'conv-1',
    supersededAt: null,
    lastConfirmedAt: null,
    lastAccessedAt: null,
    ...overrides,
  };
}

describe('weightCandidate', () => {
  it('applies the type weight', () => {
    const fact = weightCandidate(candidate({ type: 'fact', supersededAt: NOW }), { now: NOW });
    const procedure = weightCandidate(candidate({ type: 'procedure', supersededAt: NOW }), {
      now: NOW,
    });
    expect(fact).toBe(MEMORY_TYPE_WEIGHT.fact);
    expect(procedure).toBe(MEMORY_TYPE_WEIGHT.procedure);
  });

  it('applies the supersession-terminal boost to non-superseded rows', () => {
    const active = weightCandidate(candidate({ supersededAt: null }), { now: NOW });
    const superseded = weightCandidate(candidate({ supersededAt: NOW }), { now: NOW });
    expect(active).toBeCloseTo(superseded * SUPERSESSION_TERMINAL_WEIGHT, 5);
  });

  it('boosts recently confirmed rows and skips stale ones', () => {
    const fresh = weightCandidate(candidate({ supersededAt: NOW, lastConfirmedAt: NOW - 1000 }), {
      now: NOW,
    });
    const stale = weightCandidate(
      candidate({ supersededAt: NOW, lastConfirmedAt: NOW - 40 * 24 * 60 * 60 * 1000 }),
      { now: NOW }
    );
    expect(fresh).toBeCloseTo(stale * LAST_CONFIRMED_WEIGHT, 5);
  });
});

describe('selectWeightedCandidates — pin floor', () => {
  it('guarantees pinned rows first regardless of weighted score', () => {
    const out = selectWeightedCandidates(
      [
        candidate({ id: 'high', rrfScore: 100, pinnedByUser: false }),
        candidate({ id: 'pin', rrfScore: 0.0001, pinnedByUser: true }),
      ],
      { now: NOW }
    );
    expect(out[0]?.id).toBe('pin');
  });

  it('preserves an extreme-length row when the user explicitly pinned it', () => {
    const huge = 'x'.repeat(DURABLE_BUDGET_CHARS + 500);
    const out = selectWeightedCandidates(
      [candidate({ id: 'pin', content: huge, pinnedByUser: true })],
      { now: NOW }
    );
    expect(out.map((item) => item.id)).toEqual(['pin']);
  });

  it('rejects the same extreme-length legacy row when it is not pinned', () => {
    const huge = 'x'.repeat(DURABLE_BUDGET_CHARS + 500);
    const out = selectWeightedCandidates(
      [candidate({ id: 'legacy', content: huge, pinnedByUser: false })],
      { now: NOW }
    );
    expect(out).toEqual([]);
  });
});

describe('selectWeightedCandidates — diversity cap', () => {
  it('caps non-pinned rows per source conversation at 3', () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      candidate({ id: `m-${i}`, rrfScore: 10 - i, sourceConversationId: 'conv-x' })
    );
    const out = selectWeightedCandidates(rows, { now: NOW });
    expect(out).toHaveLength(MAX_PER_SOURCE_CONVERSATION);
  });

  it('pinned rows bypass the diversity cap', () => {
    const rows = [
      ...Array.from({ length: 4 }, (_, i) =>
        candidate({ id: `pin-${i}`, pinnedByUser: true, sourceConversationId: 'conv-x' })
      ),
    ];
    const out = selectWeightedCandidates(rows, { now: NOW });
    expect(out).toHaveLength(4);
  });
});

describe('selectWeightedCandidates — char budget', () => {
  it('stops admitting once the char budget is exceeded', () => {
    const chunk = Array.from({ length: 200 }, (_, index) => `word${index}`)
      .join(' ')
      .slice(0, 800);
    const rows = Array.from({ length: 5 }, (_, i) =>
      candidate({ id: `m-${i}`, content: chunk, rrfScore: 10 - i, sourceConversationId: `c-${i}` })
    );
    const out = selectWeightedCandidates(rows, { now: NOW });
    const totalChars = out.reduce((acc, r) => acc + r.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(DURABLE_BUDGET_CHARS);
    // 2200 / 800 = 2 full chunks admitted.
    expect(out).toHaveLength(2);
  });

  it('returns [] on a cold start', () => {
    expect(selectWeightedCandidates([], { now: NOW })).toEqual([]);
  });
});

describe('selectEvidenceCandidates', () => {
  function evidence(overrides: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
    return { id: 'e-1', text: 'recent work', score: 1, createdAt: 1, ...overrides };
  }

  it('orders by score then recency', () => {
    const out = selectEvidenceCandidates([
      evidence({ id: 'a', score: 1, createdAt: 5 }),
      evidence({ id: 'b', score: 2, createdAt: 1 }),
      evidence({ id: 'c', score: 2, createdAt: 9 }),
    ]);
    expect(out.map((e) => e.id)).toEqual(['c', 'b', 'a']);
  });

  it('honors the evidence char budget', () => {
    const chunk = 'z'.repeat(500);
    const rows = Array.from({ length: 5 }, (_, i) =>
      evidence({ id: `e-${i}`, text: chunk, score: 10 - i })
    );
    const out = selectEvidenceCandidates(rows);
    const total = out.reduce((acc, e) => acc + e.text.length, 0);
    expect(total).toBeLessThanOrEqual(EVIDENCE_BUDGET_CHARS);
  });
});
