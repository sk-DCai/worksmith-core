// What the agent last saw of a file, so a later write can tell whether the file
// moved on underneath it.
//
// F-18: `fs.write`/`fs.edit` carry no mtime, size or hash check, so nothing
// detects that bytes changed since the model read them. The register noted that
// the only structural protection was ACCIDENTAL — the model could not hold stale
// content because it had no history. History is wired now (22390f5), so the
// accident is gone and the model genuinely can carry a stale copy across turns.
// This store is the deliberate replacement for that accident.

import { describe, expect, it } from 'vitest';
import { createInMemoryFileReadReceipts, READ_RECEIPT_CAPACITY } from '../read-receipts.js';

describe('createInMemoryFileReadReceipts', () => {
  /**
   * The tri-state is load-bearing and is NOT a nullable string dressed up.
   * `undefined` means "never observed" — no precondition can be formed, so the
   * write must proceed as it does today. `null` means "observed to be ABSENT" —
   * a real precondition, and the one that catches a file appearing under a
   * create. A hash means "observed with these bytes".
   */
  it('tells never-observed apart from observed-absent', () => {
    const receipts = createInMemoryFileReadReceipts();
    expect(receipts.expected('/a/never.md')).toBeUndefined();
    receipts.observed('/a/gone.md', null);
    expect(receipts.expected('/a/gone.md')).toBeNull();
    receipts.observed('/a/here.md', 'hash-1');
    expect(receipts.expected('/a/here.md')).toBe('hash-1');
  });

  it('replaces an earlier observation of the same path', () => {
    const receipts = createInMemoryFileReadReceipts();
    receipts.observed('/a/one.md', 'hash-1');
    receipts.observed('/a/one.md', 'hash-2');
    expect(receipts.expected('/a/one.md')).toBe('hash-2');
  });

  it('keeps paths independent', () => {
    const receipts = createInMemoryFileReadReceipts();
    receipts.observed('/a/one.md', 'hash-1');
    receipts.observed('/a/two.md', 'hash-2');
    expect(receipts.expected('/a/one.md')).toBe('hash-1');
    expect(receipts.expected('/a/two.md')).toBe('hash-2');
  });

  it('forgets a path on request', () => {
    const receipts = createInMemoryFileReadReceipts();
    receipts.observed('/a/one.md', 'hash-1');
    receipts.forget('/a/one.md');
    expect(receipts.expected('/a/one.md')).toBeUndefined();
  });

  /**
   * A long run touching thousands of files must not accumulate a receipt per
   * file forever. Evicting the least recently observed is the right direction to
   * lose them in: an evicted receipt costs a guard, never a wrong answer — the
   * write falls back to the unguarded behaviour it has today rather than
   * refusing something it should allow.
   */
  it('evicts the least recently observed once it is full', () => {
    const receipts = createInMemoryFileReadReceipts(3);
    receipts.observed('/a/1', 'h1');
    receipts.observed('/a/2', 'h2');
    receipts.observed('/a/3', 'h3');
    receipts.observed('/a/1', 'h1-again'); // refreshes /a/1
    receipts.observed('/a/4', 'h4'); // evicts /a/2, the coldest

    expect(receipts.expected('/a/2')).toBeUndefined();
    expect(receipts.expected('/a/1')).toBe('h1-again');
    expect(receipts.expected('/a/3')).toBe('h3');
    expect(receipts.expected('/a/4')).toBe('h4');
  });

  it('exposes a default capacity that bounds the store', () => {
    expect(READ_RECEIPT_CAPACITY).toBeGreaterThan(0);
    const receipts = createInMemoryFileReadReceipts();
    for (let index = 0; index < READ_RECEIPT_CAPACITY + 5; index += 1) {
      receipts.observed(`/a/${index}`, `h${index}`);
    }
    expect(receipts.size()).toBe(READ_RECEIPT_CAPACITY);
  });
});
