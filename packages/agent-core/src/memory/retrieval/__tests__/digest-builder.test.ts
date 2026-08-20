import { describe, expect, it } from 'vitest';

import type { DurableMemorySnippet, EvidenceMemorySnippet } from '../../../turn-loop/types.js';
import { buildRecallDigest } from '../digest-builder.js';
import type { EvidenceCandidate, FusedCandidate } from '../weight-and-budget.js';

const NOW = 1_000_000_000;

function item(overrides: Partial<FusedCandidate> = {}): FusedCandidate {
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

describe('buildRecallDigest provenance (W0b item 10)', () => {
  it('freezes each snippet with the origin its candidate carried', () => {
    const digest = buildRecallDigest({
      items: [
        { ...item({ id: 'taught' }), provenanceKind: 'taught' },
        { ...item({ id: 'external', rrfScore: 0.5 }), provenanceKind: 'external' },
      ],
      evidence: [
        {
          id: 'e-1',
          text: 'A fetched page said something about the release notes.',
          score: 1,
          provenanceKind: 'external',
        },
      ],
      context: { now: NOW },
    });
    expect(digest.snippets.map((snippet) => snippet.provenanceKind)).toEqual([
      'taught',
      'external',
      'external',
    ]);
  });

  it('resolves an unstamped candidate to the fail-closed default', () => {
    // Freeze time is the last chance to answer: the snapshot is what every later
    // turn of the conversation renders, so a snippet that left without an origin
    // could never get one back.
    const digest = buildRecallDigest({ items: [item()], context: { now: NOW } });
    expect(digest.snippets[0]?.provenanceKind).toBe('derived');
  });
});

describe('buildRecallDigest', () => {
  it('maps durable items to durable snippets in policy order', () => {
    const digest = buildRecallDigest({
      items: [
        item({ id: 'low', rrfScore: 0.1, content: 'low' }),
        item({ id: 'high', rrfScore: 10, content: 'high' }),
      ],
      context: { now: NOW },
    });
    const durable = digest.snippets.filter((s): s is DurableMemorySnippet => s.kind !== 'evidence');
    expect(durable.map((s) => s.text)).toEqual(['high', 'low']);
    expect(digest.surfacedMemoryIds).toEqual(['high', 'low']);
  });

  it('places pinned durable items first', () => {
    const digest = buildRecallDigest({
      items: [
        item({ id: 'high', rrfScore: 99, content: 'high' }),
        item({ id: 'pin', rrfScore: 0.001, pinnedByUser: true, content: 'pin' }),
      ],
      context: { now: NOW },
    });
    expect(digest.surfacedMemoryIds[0]).toBe('pin');
  });

  it('maps evidence candidates to evidence snippets after durable', () => {
    const evidence: EvidenceCandidate[] = [
      {
        id: 'e-1',
        text: 'Ran fs_read on report.md',
        title: 'Tool fs_read succeeded',
        score: 1,
        kind: 'tool_trace',
        sourceRefs: [{ kind: 'tool_call', id: 'call-1', partId: 'p-1' }],
        createdAt: 5,
        conversationId: 'conv-1',
        taskId: null,
      },
    ];
    const digest = buildRecallDigest({ items: [item()], evidence, context: { now: NOW } });
    const evidenceSnippets = digest.snippets.filter(
      (s): s is EvidenceMemorySnippet => s.kind === 'evidence'
    );
    expect(evidenceSnippets).toHaveLength(1);
    expect(evidenceSnippets[0]?.text).toBe('Ran fs_read on report.md');
    expect(evidenceSnippets[0]?.evidenceKind).toBe('tool_trace');
    expect(evidenceSnippets[0]?.sourceRefs?.[0]).toEqual({
      kind: 'tool_call',
      id: 'call-1',
      partId: 'p-1',
    });
    // Durable precedes evidence.
    expect(digest.snippets[0]?.kind).not.toBe('evidence');
    expect(digest.snippets[digest.snippets.length - 1]?.kind).toBe('evidence');
  });

  it('returns empty snippets on a cold start', () => {
    const digest = buildRecallDigest({ items: [], context: { now: NOW } });
    expect(digest.snippets).toEqual([]);
    expect(digest.surfacedMemoryIds).toEqual([]);
  });

  it('keeps legacy empty, extreme, and repetitive rows out of the digest', () => {
    const repetitive = Array.from({ length: 12 }, () => 'alpha beta gamma').join(' ');
    const digest = buildRecallDigest({
      items: [
        item({ id: 'empty', content: '   ' }),
        item({ id: 'long', content: 'x'.repeat(1_201) }),
        item({ id: 'repeat', content: repetitive }),
        item({ id: 'good', content: 'The fiscal year starts in July' }),
      ],
      evidence: [
        { id: 'e-junk', text: repetitive },
        { id: 'e-good', text: 'The signed deployment receipt completed successfully.' },
      ],
      context: { now: NOW },
    });

    expect(digest.surfacedMemoryIds).toEqual(['good']);
    expect(digest.snippets.map((snippet) => snippet.text)).toEqual([
      'The fiscal year starts in July',
      'The signed deployment receipt completed successfully.',
    ]);
  });

  it('respects the diversity cap through the builder', () => {
    const items = Array.from({ length: 5 }, (_, i) =>
      item({ id: `m-${i}`, rrfScore: 10 - i, sourceConversationId: 'conv-x', content: `c${i}` })
    );
    const digest = buildRecallDigest({ items, context: { now: NOW } });
    expect(digest.surfacedMemoryIds).toHaveLength(3);
  });
});
