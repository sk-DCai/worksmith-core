import { describe, expect, it } from 'vitest';

import { createInMemoryMemoryStore } from '../in-memory-memory-store.js';
import type { MemoryItemDraft } from '../memory-store-port.js';
import type { MemoryScope } from '../scope.js';

function draft(scope: MemoryScope, overrides: Partial<MemoryItemDraft> = {}): MemoryItemDraft {
  return {
    scope,
    type: 'fact',
    category: 'business',
    content: 'Alice runs sales ops.',
    source: null,
    confidence: 0.8,
    isActive: true,
    entity: null,
    modality: 'fact',
    writtenBy: 'agent',
    sourceConversationId: null,
    pinnedByUser: false,
    pinnedAt: null,
    ...overrides,
  };
}

describe('createInMemoryMemoryStore', () => {
  it('writes, searches, supersedes, and pins immutable rows', async () => {
    let now = 1_000;
    let sequence = 0;
    const store = createInMemoryMemoryStore(undefined, {
      now: () => {
        now += 1;
        return now;
      },
      idFactory: () => {
        sequence += 1;
        return `memory-${sequence}`;
      },
    });
    const agentScope = { kind: 'agent' as const, agentId: 'agent-1' };
    const first = await store.write(draft(agentScope));
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.scope)).toBe(true);
    await store.write(
      draft({ kind: 'agent', agentId: 'agent-2' }, { content: 'Other agent memory' })
    );

    expect((await store.listByScope(agentScope)).map((item) => item.id)).toEqual([first.id]);
    expect((await store.search(agentScope, { query: 'alice sales' }))[0]?.id).toBe(first.id);

    const { superseded, replacement } = await store.supersede(
      first.id,
      draft(agentScope, { content: 'Alice leads revenue operations.' })
    );
    expect(superseded).not.toBe(first);
    expect(superseded.supersededBy).toBe(replacement.id);
    expect(first.supersededBy).toBeNull();
    expect((await store.listByScope(agentScope))[0]?.id).toBe(replacement.id);

    const pinned = await store.setPinned(replacement.id, true, 2_000);
    expect(pinned.pinnedAt).toBe(2_000);
    expect(replacement.pinnedAt).toBeNull();
  });

  it.each([
    { kind: 'user' as const, userId: 'user-1' },
    { kind: 'agent' as const, agentId: 'agent-1' },
    { kind: 'project' as const, projectId: 'project-1' },
    { kind: 'conversation' as const, conversationId: 'conversation-1' },
    { kind: 'task' as const, taskId: 'task-1' },
  ])('faithfully stores and returns $kind scoped rows', async (scope) => {
    const store = createInMemoryMemoryStore();
    const written = await store.write(draft(scope));

    expect(written.scope).toEqual(scope);
    expect(await store.listByScope(scope)).toEqual([written]);
    expect(await store.search(scope, { query: 'alice' })).toEqual([written]);
  });

  it('reinforces without adding a row: bumps lastConfirmedAt, never lowers confidence', async () => {
    const store = createInMemoryMemoryStore();
    const agentScope = { kind: 'agent' as const, agentId: 'agent-1' };
    const written = await store.write(draft(agentScope, { confidence: 0.8 }));

    const bumped = await store.reinforce(written.id, 9_000, { confidence: 0.4 });
    expect(bumped.confidence).toBe(0.8);
    expect(bumped.lastConfirmedAt).toBe(9_000);
    expect(bumped.updatedAt).toBe(9_000);
    expect(await store.listByScope(agentScope)).toHaveLength(1);

    const raised = await store.reinforce(written.id, 10_000, { confidence: 0.95 });
    expect(raised.confidence).toBe(0.95);

    await expect(store.reinforce('missing', 1)).rejects.toThrow();
  });

  it('requires a replacement to stay in the same scope', async () => {
    const store = createInMemoryMemoryStore();
    const original = await store.write(draft({ kind: 'project', projectId: 'project-1' }));

    await expect(
      store.supersede(original.id, draft({ kind: 'project', projectId: 'project-2' }))
    ).rejects.toThrow('same scope');
  });

  it('validates drafts and missing ids', async () => {
    const store = createInMemoryMemoryStore();
    await expect(
      store.write(draft({ kind: 'agent', agentId: 'agent-1' }, { confidence: 2 }))
    ).rejects.toThrow();
    await expect(store.setActive('missing', false)).rejects.toThrow();
  });
});
