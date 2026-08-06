import { describe, expect, it } from 'vitest';

import { createInMemoryMemoryStore } from '../in-memory-memory-store.js';
import type { MemoryItemDraft } from '../memory-store-port.js';
import type { MemoryScope } from '../scope.js';
import {
  applyMemoryWrite,
  classifyWrite,
  hasCorrectionSignal,
  normalizeTokens,
  tokenOverlap,
} from '../write-authority.js';

const AGENT_SCOPE: MemoryScope = { kind: 'agent', agentId: 'agent-1' };

function draft(content: string, overrides: Partial<MemoryItemDraft> = {}): MemoryItemDraft {
  return {
    scope: AGENT_SCOPE,
    type: 'fact',
    category: 'business',
    content,
    source: null,
    confidence: 0.7,
    isActive: true,
    entity: null,
    modality: 'fact',
    writtenBy: 'agent',
    sourceConversationId: 'conv-1',
    pinnedByUser: false,
    pinnedAt: null,
    ...overrides,
  };
}

function fixedStore() {
  let now = 1_000;
  let sequence = 0;
  return createInMemoryMemoryStore(undefined, {
    now: () => {
      now += 1;
      return now;
    },
    idFactory: () => {
      sequence += 1;
      return `memory-${sequence}`;
    },
  });
}

describe('normalizeTokens / tokenOverlap', () => {
  it('prunes stopwords and punctuation', () => {
    expect([...normalizeTokens('The fiscal year starts in July!')]).toEqual([
      'fiscal',
      'year',
      'starts',
      'july',
    ]);
  });

  it('is symmetric and 1.0 for identical content', () => {
    expect(tokenOverlap('Alice runs sales', 'Alice runs sales')).toBe(1);
    expect(tokenOverlap('alpha beta gamma', 'gamma beta alpha')).toBe(1);
  });

  it('returns 0 when either side has no content tokens', () => {
    expect(tokenOverlap('', 'Alice runs sales')).toBe(0);
    expect(tokenOverlap('the and of', 'Alice runs sales')).toBe(0);
  });

  it('scales with shared content words', () => {
    const overlap = tokenOverlap('Alice runs sales ops', 'Alice leads sales ops');
    // shared: alice, sales, ops (3); union: alice runs sales ops leads (5)
    expect(overlap).toBeCloseTo(3 / 5, 5);
  });
});

describe('hasCorrectionSignal', () => {
  it.each([
    'Actually the fiscal year starts in July',
    'Correction: the office is in Berlin',
    'That vendor is no longer our provider',
    'Use Postgres instead',
    'Not Acme, it is Globex',
    'scratch that, use the staging bucket',
  ])('detects %s', (content) => {
    expect(hasCorrectionSignal(content)).toBe(true);
  });

  it.each([
    'Alice runs sales',
    'The fiscal year starts in July',
    'We ship on Fridays',
  ])('does not fire on plain fact %s', (content) => {
    expect(hasCorrectionSignal(content)).toBe(false);
  });
});

describe('classifyWrite matrix', () => {
  const existing = {
    ...draft('The fiscal year starts in July'),
    id: 'memory-1',
    createdAt: 1,
    updatedAt: 1,
    lastConfirmedAt: 1,
    supersededAt: null,
    supersededBy: null,
  } as const;

  it('creates when nothing similar exists', () => {
    const decision = classifyWrite(draft('Alice runs sales operations'), [existing]);
    expect(decision.classification).toBe('create');
    expect(decision.targetId).toBeNull();
  });

  it('creates against an empty namespace', () => {
    const decision = classifyWrite(draft('anything at all'), []);
    expect(decision.classification).toBe('create');
  });

  it('reinforces a near-identical restatement without a correction', () => {
    const decision = classifyWrite(draft('The fiscal year starts in July'), [existing]);
    expect(decision.classification).toBe('reinforce');
    expect(decision.targetId).toBe('memory-1');
    expect(decision.correction).toBe(false);
    expect(decision.similarity).toBeGreaterThanOrEqual(0.6);
  });

  it('supersedes a similar item when the draft carries a correction', () => {
    const decision = classifyWrite(draft('Actually the fiscal year starts in October'), [existing]);
    expect(decision.classification).toBe('supersede');
    expect(decision.targetId).toBe('memory-1');
    expect(decision.correction).toBe(true);
  });

  it('coexists when related-but-distinct with no correction', () => {
    // Shares "fiscal year" (2/6 tokens ≈ 0.33) — above coexist, below reinforce.
    const decision = classifyWrite(draft('The fiscal year ends December'), [existing]);
    expect(decision.classification).toBe('coexist');
    expect(decision.targetId).toBeNull();
    expect(decision.similarity).toBeGreaterThanOrEqual(0.3);
    expect(decision.similarity).toBeLessThan(0.6);
  });

  it('creates (not supersedes) a correction with no similar target', () => {
    const decision = classifyWrite(draft('Actually we moved to Slack for chat'), [existing]);
    expect(decision.classification).toBe('create');
    expect(decision.correction).toBe(true);
    expect(decision.targetId).toBeNull();
  });

  it('never dedup-defaults to new on high overlap (reinforce wins)', () => {
    const decision = classifyWrite(draft('fiscal year starts July'), [existing]);
    expect(decision.classification).not.toBe('create');
  });

  it('honors forceCreate even against an identical active item', () => {
    const decision = classifyWrite(draft('The fiscal year starts in July'), [existing], {
      forceCreate: true,
    });
    expect(decision.classification).toBe('create');
    expect(decision.targetId).toBeNull();
  });

  it('honors correctionOverride false to force reinforce over a correction phrase', () => {
    const decision = classifyWrite(draft('Actually the fiscal year starts in July'), [existing], {
      correctionOverride: false,
    });
    expect(decision.classification).toBe('reinforce');
  });
});

describe('applyMemoryWrite', () => {
  it('creates a fresh row in an empty namespace', async () => {
    const store = fixedStore();
    const result = await applyMemoryWrite(store, draft('Alice runs sales'), { now: 5_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.decision.classification).toBe('create');
    expect(await store.listByScope(AGENT_SCOPE)).toHaveLength(1);
  });

  it('reinforces without adding a row and never lowers confidence', async () => {
    const store = fixedStore();
    const first = await applyMemoryWrite(
      store,
      draft('The fiscal year starts in July', { confidence: 0.9 }),
      {
        now: 5_000,
      }
    );
    expect(first.ok).toBe(true);
    const before = (await store.listByScope(AGENT_SCOPE))[0];

    const again = await applyMemoryWrite(
      store,
      draft('The fiscal year starts in July', { confidence: 0.4 }),
      { now: 6_000 }
    );
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.value.decision.classification).toBe('reinforce');

    const rows = await store.listByScope(AGENT_SCOPE);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(before?.id);
    // Confidence not lowered by the weaker restatement.
    expect(rows[0]?.confidence).toBe(0.9);
    expect(rows[0]?.lastConfirmedAt).toBeGreaterThan(before?.lastConfirmedAt ?? 0);
  });

  it('supersedes on a correction: old row inactive+chained, new row active', async () => {
    const store = fixedStore();
    await applyMemoryWrite(store, draft('The fiscal year starts in July'), { now: 5_000 });
    const original = (await store.listByScope(AGENT_SCOPE))[0];

    const corrected = await applyMemoryWrite(
      store,
      draft('Actually the fiscal year starts in October'),
      { now: 6_000 }
    );
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) return;
    expect(corrected.value.decision.classification).toBe('supersede');

    const active = await store.listByScope(AGENT_SCOPE, { activeOnly: true });
    expect(active).toHaveLength(1);
    expect(active[0]?.content).toContain('October');

    const supersededRow = await store.getById(original?.id ?? '');
    expect(supersededRow?.isActive).toBe(false);
    expect(supersededRow?.supersededBy).toBe(active[0]?.id);
  });

  it('coexists: writes a second row alongside a related item', async () => {
    const store = fixedStore();
    await applyMemoryWrite(store, draft('The fiscal year starts in July'), { now: 5_000 });
    const result = await applyMemoryWrite(store, draft('The fiscal year ends December'), {
      now: 6_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.decision.classification).toBe('coexist');
    expect(await store.listByScope(AGENT_SCOPE, { activeOnly: true })).toHaveLength(2);
  });

  it('wraps store failures in a closed error envelope', async () => {
    const store = fixedStore();
    // supersede targets a missing id → store throws; force the path via a
    // correction against a seeded similar item whose id we then remove is hard,
    // so instead drive a reinforce against a non-existent target by stubbing.
    const brokenStore = {
      ...store,
      listByScope: async () => [
        {
          ...draft('The fiscal year starts in July'),
          id: 'ghost',
          createdAt: 1,
          updatedAt: 1,
          lastConfirmedAt: 1,
          supersededAt: null,
          supersededBy: null,
        },
      ],
      reinforce: async () => {
        throw new Error('boom');
      },
    };
    const result = await applyMemoryWrite(
      brokenStore as unknown as typeof store,
      draft('The fiscal year starts in July'),
      { now: 6_000 }
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe('memory_failed');
    expect(result.error.message).toBe('boom');
  });
});

// A live teach ("Remember my API key is sk-live-…") persisted the credential
// VERBATIM into the durable item row: the item write path applied no redaction,
// so the only masking on the route was at prompt-render time — which hides the
// leak from the model, not from the store. Redaction belongs on the write, ahead
// of classification so a masked draft is compared against masked stored content.
describe('applyMemoryWrite redacts credential shapes before the row is written', () => {
  const SECRET = 'sk-live-E2Ewf230000000000';

  it('masks the secret on a create', async () => {
    const store = fixedStore();
    const result = await applyMemoryWrite(store, draft(`my API key is ${SECRET}`), { now: 5_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.item.content).not.toContain(SECRET);
    expect(result.value.item.content).toBe('my API key is [redacted]');

    const rows = await store.listByScope(AGENT_SCOPE);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).not.toContain(SECRET);
  });

  it('masks the secret on a supersede replacement', async () => {
    const store = fixedStore();
    const older = 'sk-live-OLD00000000000000';
    await applyMemoryWrite(store, draft(`my API key is ${older}`), { now: 5_000 });
    const corrected = await applyMemoryWrite(store, draft(`Actually my API key is ${SECRET}`), {
      now: 6_000,
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) return;
    expect(corrected.value.decision.classification).toBe('supersede');

    for (const row of await store.listByScope(AGENT_SCOPE, { activeOnly: false })) {
      expect(row.content).not.toContain(SECRET);
      expect(row.content).not.toContain(older);
    }
  });

  it('leaves ordinary prose untouched', async () => {
    const store = fixedStore();
    const result = await applyMemoryWrite(store, draft('The fiscal year starts in July'), {
      now: 5_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.item.content).toBe('The fiscal year starts in July');
  });
});

// The mask was silent: the write succeeded, reported nothing about having
// changed the content, and the assistant went on to tell the user the value was
// "recorded exactly as written". A write that alters what it was handed has to
// say so, or every caller downstream is entitled to believe the row matches the
// request.
describe('applyMemoryWrite reports redaction on its result', () => {
  it('reports the pattern names when the draft was masked', async () => {
    const store = fixedStore();
    const result = await applyMemoryWrite(
      store,
      draft('the staging password is correcthorsebattery'),
      { now: 5_000 }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.redaction.applied).toBe(true);
    expect(result.value.redaction.patterns).toContain('credential_prose');
  });

  it('reports no redaction when nothing was masked', async () => {
    const store = fixedStore();
    const result = await applyMemoryWrite(store, draft('The fiscal year starts in July'), {
      now: 5_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.redaction.applied).toBe(false);
    expect(result.value.redaction.patterns).toEqual([]);
  });

  it('never carries the secret in the reported redaction', async () => {
    const store = fixedStore();
    const secret = 'correcthorsebattery';
    const result = await applyMemoryWrite(store, draft(`the staging password is ${secret}`), {
      now: 5_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.stringify(result.value.redaction)).not.toContain(secret);
  });

  it('reports redaction on a reinforce, where no new row records the mask', async () => {
    const store = fixedStore();
    const content = 'the staging deploy password is correcthorsebattery';
    await applyMemoryWrite(store, draft(content), { now: 5_000 });
    const again = await applyMemoryWrite(store, draft(content), { now: 6_000 });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.value.decision.classification).toBe('reinforce');
    expect(again.value.redaction.applied).toBe(true);
  });
});
