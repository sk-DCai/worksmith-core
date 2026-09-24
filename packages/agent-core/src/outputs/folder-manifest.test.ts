import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildFolderManifest, folderMemberSelection, verifyFolderManifest } from './folder-manifest.js';

const file = (path: string, bytes = 'html') => ({
  path,
  size: Buffer.byteLength(bytes),
  contentHash: createHash('sha256').update(bytes).digest('hex'),
});

describe('folder manifest identity', () => {
  it('ignores enumeration order and does not mutate caller rows', () => {
    const rows = [file('index.html'), file('assets/main.js')];
    const original = structuredClone(rows);
    expect(buildFolderManifest(rows)).toEqual(buildFolderManifest([...rows].reverse()));
    expect(rows).toEqual(original);
  });

  it('changes identity for one changed byte, member name, size, or entry', () => {
    const rows = [file('a.html'), file('index.html')];
    const original = buildFolderManifest(rows);
    for (const variant of [
      buildFolderManifest([file('a.html', 'htmL'), rows[1]!]),
      buildFolderManifest([file('b.html'), rows[1]!]),
      buildFolderManifest([file('a.html', 'html!'), rows[1]!]),
      buildFolderManifest(rows, { entry: 'a.html' }),
    ]) expect(variant.rootHash).not.toBe(original.rootHash);
    expect(verifyFolderManifest(original)).toEqual(original);
    expect(() => verifyFolderManifest({ ...original, entry: 'a.html' })).toThrow();
  });

  it('allows only the exact hidden member and its traversal ancestors', () => {
    const selection = { entry: 'index.html', includeDotfiles: ['.well-known/a.json'] };
    expect(folderMemberSelection('.well-known', true, selection)).toBe('traverse');
    expect(folderMemberSelection('.well-known/a.json', false, selection)).toBe('include');
    expect(folderMemberSelection('.well-known/b.json', false, selection)).toBe('exclude');
    expect(folderMemberSelection('.well-known/nested', true, selection)).toBe('exclude');
    expect(folderMemberSelection('.worksmith', true, selection)).toBe('exclude');
    expect(() => buildFolderManifest([file('index.html')], selection)).toThrow();
    expect(() => buildFolderManifest([file('index.html'), file('.env')])).toThrow();
    expect(buildFolderManifest([file('index.html'), file('.well-known/a.json')], selection).manifest).toHaveLength(2);
  });
});
