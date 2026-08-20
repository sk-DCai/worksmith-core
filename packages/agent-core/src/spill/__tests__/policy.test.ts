import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createLocalSpillStore, type SpillStore } from '../local-store.js';
import {
  createToolResultSpill,
  headTailPreview,
  isSpillExemptTool,
  SPILL_MAX_INLINE_BYTES,
  utf8ByteLength,
} from '../policy.js';

const roots: string[] = [];

function tempStore(): SpillStore {
  const root = mkdtempSync(join(tmpdir(), 'worksmith-spill-policy-'));
  roots.push(root);
  return createLocalSpillStore({ root });
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

/** A store whose every write fails, the way a full or read-only disk would. */
const brokenStore: SpillStore = {
  saveText: async () => {
    throw new Error('ENOSPC: no space left on device');
  },
};

function oversized(bytes = SPILL_MAX_INLINE_BYTES * 2): string {
  // Distinct head and tail so the preview can be checked for both ends.
  const filler = 'M'.repeat(bytes - 20);
  return `HEAD-MARKER${filler}TAIL-MARK`;
}

describe('isSpillExemptTool', () => {
  it('exempts the read family so a spill can never cause a read loop', () => {
    expect(isSpillExemptTool('read')).toBe(true);
    expect(isSpillExemptTool('fs.read')).toBe(true);
    expect(isSpillExemptTool('docs.read')).toBe(true);
  });

  it('exempts nothing else', () => {
    expect(isSpillExemptTool('fs.search')).toBe(false);
    expect(isSpillExemptTool('fs.read_sheet')).toBe(false);
    expect(isSpillExemptTool('shell.run')).toBe(false);
    expect(isSpillExemptTool('reader')).toBe(false);
  });
});

describe('headTailPreview', () => {
  it('splits the budget half to the head and half to the tail', () => {
    const preview = headTailPreview('abcdefghij', 4);

    expect(preview.text).toBe('abij');
    expect(preview.omittedBytes).toBe(6);
  });

  it('returns the text untouched when it already fits', () => {
    expect(headTailPreview('short', 100)).toEqual({ text: 'short', omittedBytes: 0 });
  });

  it('never cuts a multi-byte character in half', () => {
    const preview = headTailPreview('€€€€€€', 7);

    expect(preview.text).not.toContain('�');
    expect(utf8ByteLength(preview.text)).toBeLessThanOrEqual(7);
    expect(preview.omittedBytes).toBe(18 - utf8ByteLength(preview.text));
  });
});

describe('createToolResultSpill', () => {
  it('leaves a small result exactly as it was', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });
    const result = { ok: true, contents: 'small' };

    expect(await spill('fs.search', result)).toBe(result);
  });

  it('spills an oversized result and hands the model head, tail and the locator', async () => {
    const store = tempStore();
    const spill = createToolResultSpill({ scopeId: 'run-1', store });
    const text = oversized();

    const replaced = await spill('shell.run', { ok: true, stdout: text });

    const serialized = JSON.stringify(replaced);
    expect(utf8ByteLength(serialized)).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    const stdout = (replaced as { readonly stdout: string }).stdout;
    expect(stdout.startsWith('HEAD-MARKER')).toBe(true);
    expect(stdout).toContain('TAIL-MARK\n\n(Omitted ');
    expect(stdout).toContain('The full result was saved to ');
    // The surrounding shape survives, so `ok` still means what it meant.
    expect((replaced as { readonly ok: boolean }).ok).toBe(true);

    const locator = /saved to (?<path>.+)\.\)$/u.exec(stdout)?.groups?.path as string;
    expect(await readFile(locator, 'utf8')).toBe(text);
  });

  it('keeps the notice inside the cap even when the whole result is one string', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });

    const replaced = await spill('fs.search', oversized());

    expect(typeof replaced).toBe('string');
    expect(utf8ByteLength(JSON.stringify(replaced))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    expect(replaced as string).toContain('The full result was saved to ');
  });

  it('reports an omission count that matches what it actually dropped', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });
    const text = oversized();

    const replaced = (await spill('fs.search', text)) as string;

    const omitted = Number(/Omitted (?<count>\d+) bytes/u.exec(replaced)?.groups?.count);
    const preview = replaced.slice(0, replaced.lastIndexOf('\n\n'));
    expect(omitted).toBe(utf8ByteLength(text) - utf8ByteLength(preview));
  });

  it('spills a result whose bulk is spread across many strings', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });
    const matches = Array.from({ length: 200 }, (_value, index) => ({
      path: `/w/file-${index}.ts`,
      excerpt: 'y'.repeat(400),
    }));

    const replaced = await spill('fs.search', { ok: true, matches });

    expect(utf8ByteLength(JSON.stringify(replaced))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    expect(JSON.stringify(replaced)).toContain('The full result was saved to ');
  });

  it('never spills a read-family result', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });
    const result = { ok: true, contents: oversized() };

    expect(await spill('fs.read', result)).toBe(result);
  });

  it('keeps the result inline when the store fails — a spill never fails the call', async () => {
    const warnings: string[] = [];
    const spill = createToolResultSpill({
      scopeId: 'run-1',
      store: brokenStore,
      logger: { warn: (message) => warnings.push(message) },
    });
    const result = { ok: true, stdout: oversized() };

    expect(await spill('shell.run', result)).toBe(result);
    expect(warnings).toEqual(['tool result spill failed']);
  });

  it('keeps the result inline when the cap cannot hold even the notice', async () => {
    const spill = createToolResultSpill({
      scopeId: 'run-1',
      store: tempStore(),
      maxInlineBytes: 8,
    });
    const result = { ok: true, stdout: 'z'.repeat(200) };

    expect(await spill('shell.run', result)).toBe(result);
  });

  it('leaves an unserializable result alone', async () => {
    const spill = createToolResultSpill({ scopeId: 'run-1', store: tempStore() });
    const cyclic: Record<string, unknown> = { padding: oversized() };
    cyclic.self = cyclic;

    expect(await spill('shell.run', cyclic)).toBe(cyclic);
  });

  it('is a no-op when the cap is configured away', async () => {
    const spill = createToolResultSpill({
      scopeId: 'run-1',
      store: brokenStore,
      maxInlineBytes: 0,
    });
    const result = { ok: true, stdout: oversized() };

    expect(await spill('shell.run', result)).toBe(result);
  });
});
