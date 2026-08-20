import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createLocalSpillStore,
  encodeSegment,
  spillRootDir,
  spillScopeDir,
} from '../local-store.js';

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

describe('spillScopeDir', () => {
  it('scopes by an encoded id so one run cannot escape its directory', () => {
    const dir = spillScopeDir('/spill/root', '../../etc');

    expect(dirname(dir)).toBe('/spill/root');
    expect(resolve(dir).startsWith('/spill/root/')).toBe(true);
  });
});

describe('createLocalSpillStore', () => {
  it('writes the full text owner-only under a private scope directory', async () => {
    const root = tempRoot();
    const store = createLocalSpillStore({ root });

    const ref = await store.saveText({
      scopeId: 'run-1',
      suggestedName: 'shell.run.txt',
      text: 'x'.repeat(10_000),
    });

    expect(await readFile(ref.locator, 'utf8')).toHaveLength(10_000);
    expect(ref.bytes).toBe(10_000);
    expect(statSync(ref.locator).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(ref.locator)).mode & 0o777).toBe(0o700);
    expect(dirname(ref.locator)).toBe(spillScopeDir(root, 'run-1'));
  });

  it('sets the mode itself rather than leaving it to the host umask', async () => {
    // `open`'s mode argument is masked by the process umask, so the assertion
    // above passes on a 0o022 developer machine and says nothing about a host
    // whose umask touches the owner bits. Under this umask the CREATE alone
    // yields 0o400 — readable, and not writable by the owner who made it.
    const store = createLocalSpillStore({ root: tempRoot() });
    // The scope directory is created under the ordinary umask, so this test
    // isolates the FILE's mode: every umask bit that would strip owner-write
    // from the file strips it from the directory too, and a directory nothing
    // may write to fails before the mode under test is ever reached.
    await store.saveText({ scopeId: 'run-umask', suggestedName: 'first', text: 'x' });
    const previous = process.umask(0o377);
    try {
      const ref = await store.saveText({
        scopeId: 'run-umask',
        suggestedName: 'shell.run.txt',
        text: 'secret',
      });

      expect(statSync(ref.locator).mode & 0o777).toBe(0o600);
      expect(await readFile(ref.locator, 'utf8')).toBe('secret');
    } finally {
      process.umask(previous);
    }
  });

  it('reports UTF-8 bytes, not characters', async () => {
    const store = createLocalSpillStore({ root: tempRoot() });

    const ref = await store.saveText({ scopeId: 'run-1', suggestedName: 'a', text: '€'.repeat(4) });

    expect(ref.bytes).toBe(12);
  });

  it('never reuses a path, so a second spill cannot clobber the first', async () => {
    const store = createLocalSpillStore({ root: tempRoot() });

    const first = await store.saveText({ scopeId: 'r', suggestedName: 'x.txt', text: 'one' });
    const second = await store.saveText({ scopeId: 'r', suggestedName: 'x.txt', text: 'two' });

    expect(first.locator).not.toBe(second.locator);
    expect(await readFile(first.locator, 'utf8')).toBe('one');
    expect(await readFile(second.locator, 'utf8')).toBe('two');
  });

  it('rejects when the root cannot be written', async () => {
    const blocker = join(tempRoot(), 'not-a-directory');
    writeFileSync(blocker, 'file, not a folder');
    const store = createLocalSpillStore({ root: blocker });

    await expect(
      store.saveText({ scopeId: 'r', suggestedName: 'x.txt', text: 'nope' })
    ).rejects.toBeInstanceOf(Error);
  });

  it('creates the lazy default root only under the OS temp dir, and only once', () => {
    expect(spillRootDir().startsWith(tmpdir())).toBe(true);
    expect(spillRootDir()).toBe(spillRootDir());
    expect(statSync(spillRootDir()).mode & 0o777).toBe(0o700);
    rmSync(spillRootDir(), { recursive: true, force: true });
  });
});
