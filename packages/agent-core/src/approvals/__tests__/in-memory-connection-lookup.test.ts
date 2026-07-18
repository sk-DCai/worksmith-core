import { describe, expect, it } from 'vitest';

import { createInMemoryConnectionLookup } from '../in-memory-connection-lookup.js';

const query = { agentId: 'agent-1', appSlug: 'gmail' } as const;

describe('createInMemoryConnectionLookup', () => {
  it('seeds, isolates, overwrites, and removes connection rows', async () => {
    const lookup = createInMemoryConnectionLookup();
    expect(await lookup.lookup(query)).toEqual({ ok: true, value: null });

    lookup.seed(query, {
      appSlug: 'gmail',
      connectionId: 'connection-1',
      status: 'active',
      scopes: ['gmail.send'],
    });
    expect(await lookup.lookup(query)).toMatchObject({
      ok: true,
      value: { connectionId: 'connection-1' },
    });
    expect(await lookup.lookup({ ...query, agentId: 'agent-2' })).toEqual({
      ok: true,
      value: null,
    });

    lookup.seed(query, {
      appSlug: 'gmail',
      connectionId: 'connection-2',
      status: 'expired',
      scopes: [],
    });
    expect(await lookup.lookup(query)).toMatchObject({
      ok: true,
      value: { connectionId: 'connection-2', status: 'expired' },
    });
    expect(lookup.unseed(query)).toBe(true);
    expect(lookup.unseed(query)).toBe(false);
  });

  it('returns a validation error for malformed queries', async () => {
    const result = await createInMemoryConnectionLookup().lookup({
      agentId: '',
      appSlug: 'gmail',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('validation');
  });
});
