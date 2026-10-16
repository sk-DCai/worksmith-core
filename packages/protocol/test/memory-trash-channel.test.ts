import { describe, expect, it } from 'vitest';
import { channelMap, createPublicError } from '../src/index.js';

describe('recoverable memory IPC', () => {
  it('requires a version to delete and a deletion token to restore or empty', () => {
    const request = channelMap.memory.trash.request;
    for (const invalid of [
      { action: 'delete', itemId: 'memory-one' },
      { action: 'delete', itemId: 'memory-one', version: -1 },
      { action: 'restore', itemId: 'memory-one' },
      { action: 'empty', itemId: 'memory-one', restoreToken: '' },
      { action: 'delete', itemId: 'memory-one', version: 1, content: 'overwrite' },
    ])
      expect(request.safeParse(invalid).success).toBe(false);
    expect(
      request.parse({ action: 'restore', itemId: 'memory-one', restoreToken: 'deletion-cycle' })
    ).toEqual({ action: 'restore', itemId: 'memory-one', restoreToken: 'deletion-cycle' });
  });
  it('preserves a failed read as a failure, with no empty-list projection', () => {
    const failure = { ok: false, error: createPublicError('runtime_unavailable') };
    expect(channelMap.memory.trash.response.parse(failure)).toEqual(failure);
    expect(channelMap.memory.trash.response.safeParse({ ok: true, value: {} }).success).toBe(false);
  });
});
