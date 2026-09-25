import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createDirectorySpillStore, encodeSegment } from '../local-store.js';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'worksmith-spill-test-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe('encodeSegment', () => {
  it('keeps a plain name readable', () => {
    expect(encodeSegment('fs.search.txt')).toBe('fs.search.txt');
  });

  it('neutralizes traversal, separators and NUL', () => {
    expect(encodeSegment('..')).toBe('~002E~002E');
    expect(encodeSegment('.')).toBe('~002E');
    expect(encodeSegment('../../etc/passwd')).not.toContain('/');
    // The result stays ONE segment, so what is left of the dots is a literal
    // filename rather than a traversal; only the whole-segment tokens traverse.
    expect(resolve('/root', encodeSegment('../../etc/passwd')).startsWith('/root/')).toBe(true);
    expect(encodeSegment('a\u0000b')).toBe('a~0000b');
    expect(encodeSegment('a b')).toBe('a~0020b');
    expect(encodeSegment('a\\b')).not.toContain('\\');
  });

  it('never produces an empty segment', () => {
    expect(encodeSegment('')).toBe('~');
  });

  it('is injective — distinct inputs never collide', () => {
    const inputs = ['a~b', 'a', '~', '~~', 'a/b', 'a~002Fb', '..', '~002E~002E', '', '.'];
    const encoded = inputs.map(encodeSegment);

    expect(new Set(encoded).size).toBe(inputs.length);
  });
});

describe('createDirectorySpillStore', () => {
  const storeIn = (directory: string) =>
    createDirectorySpillStore({ directory: async () => directory });

  it('writes the full text owner-only as <call id>.<ext> in the host directory', async () => {
    const root = tempRoot();
    const ref = await storeIn(root).saveText({
      callId: 'call-1',
      extension: 'txt',
      text: 'x'.repeat(10_000),
    });

    expect(ref.locator).toBe(join(root, 'call-1.txt'));
    expect(await readFile(ref.locator, 'utf8')).toHaveLength(10_000);
    expect(ref.bytes).toBe(10_000);
    expect(statSync(ref.locator).mode & 0o777).toBe(0o600);
  });

  it('sets the mode itself rather than leaving it to the host umask', async () => {
    // `open`'s mode argument is masked by the process umask; under this umask
    // the CREATE alone yields 0o400 — readable, and not writable by its owner.
    const store = storeIn(tempRoot());
    const previous = process.umask(0o377);
    try {
      const ref = await store.saveText({ callId: 'call-umask', extension: 'txt', text: 'secret' });

      expect(statSync(ref.locator).mode & 0o777).toBe(0o600);
      expect(await readFile(ref.locator, 'utf8')).toBe('secret');
    } finally {
      process.umask(previous);
    }
  });

  it('encodes a hostile call id into one segment inside the directory', async () => {
    const root = tempRoot();
    const ref = await storeIn(root).saveText({
      callId: '../../etc/x',
      extension: 'json',
      text: '{}',
    });

    expect(dirname(ref.locator)).toBe(root);
    expect(ref.locator.endsWith('.json')).toBe(true);
  });

  it('reports UTF-8 bytes, not characters', async () => {
    const ref = await storeIn(tempRoot()).saveText({
      callId: 'a',
      extension: 'txt',
      text: '€'.repeat(4),
    });

    expect(ref.bytes).toBe(12);
  });

  it('never overwrites: a call id seen twice gets a second file', async () => {
    const store = storeIn(tempRoot());

    const first = await store.saveText({ callId: 'x', extension: 'txt', text: 'one' });
    const second = await store.saveText({ callId: 'x', extension: 'txt', text: 'two' });

    expect(first.locator).not.toBe(second.locator);
    expect(await readFile(first.locator, 'utf8')).toBe('one');
    expect(await readFile(second.locator, 'utf8')).toBe('two');
  });

  it('rejects when the directory cannot be written', async () => {
    const blocker = join(tempRoot(), 'not-a-directory');
    writeFileSync(blocker, 'file, not a folder');

    await expect(
      storeIn(blocker).saveText({ callId: 'r', extension: 'txt', text: 'nope' })
    ).rejects.toBeInstanceOf(Error);
  });
});
