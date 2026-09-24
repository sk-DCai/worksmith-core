import { createHash } from 'node:crypto';
import { encodeFolderManifest } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import {
  buildFolderManifest,
  folderMemberSelection,
  verifyFolderManifest,
} from './folder-manifest.js';

const file = (path: string, bytes = 'html') => ({
  path,
  size: Buffer.byteLength(bytes),
  contentHash: createHash('sha256').update(bytes).digest('hex'),
});

describe('folder manifest identity', () => {
  it.each([
    {
      name: 'V1 minimal',
      entry: 'index.html',
      members: [file('index.html')],
      rootHash: '799b98a462ef4771c4ade1a5cafd04cbb41cd9e0828a80ef7c41be2c3255bb68',
    },
    {
      name: 'V2 two files',
      entry: 'index.html',
      members: [file('index.html', '<h1>Hi</h1>'), file('assets/main.js', 'console.log(1)')],
      rootHash: 'a8cc99234cd5923cab12709e744342d4a416c88c5fdf77b568da22bd17e09bf7',
    },
    {
      name: 'V3 entry change',
      entry: 'a.html',
      members: [file('index.html'), file('a.html')],
      rootHash: '4edbbaaaa32914360a1ac8d6fe396c352b020748485380950b76032e6dec676e',
    },
    {
      name: 'V4 order trap',
      entry: 'index.html',
      members: [
        file('index.html', 'x'),
        file('😀.html', 'e'),
        file('Ａ.html', 'a'),
        file('é.html', 'c'),
        file('Z.html', 'z'),
      ],
      rootHash: 'dc54cfce797a03a1d7a5f086115b268c4789ac8787362442da9f1e9e7d8a49ca',
    },
    {
      name: 'V5 JSON escaping',
      entry: 'index.html',
      members: [file('index.html', 'x'), file(`q"uote/it's.txt`, 'q')],
      rootHash: 'b81760c2e23fb22c26b2b82377285e45c2b806a8f1a6a05a380cef0ae189ba57',
    },
  ])('pins independently recomputed $name rootHash', ({ entry, members, rootHash }) => {
    expect(buildFolderManifest(members, { entry }).rootHash).toBe(rootHash);
  });

  it('pins V1 exact canonical encoding independently of the encoder', () => {
    const member = file('index.html');
    expect(encodeFolderManifest('index.html', [member])).toBe(
      '["worksmith.folder.v1","index.html",[["index.html",4,"e5e239560bc125a20ff2ac1fea50915bc198dd4f5b5256ec447a8a71e00132b3"]]]'
    );
  });

  it('ignores enumeration order and does not mutate caller rows', () => {
    const rows = [file('index.html'), file('assets/main.js')];
    const original = structuredClone(rows);
    expect(buildFolderManifest(rows)).toEqual(buildFolderManifest([...rows].reverse()));
    expect(rows).toEqual(original);
  });

  it('changes identity for one changed byte, member name, size, or entry', () => {
    const entry = file('index.html');
    const rows = [file('a.html'), entry];
    const original = buildFolderManifest(rows);
    for (const variant of [
      buildFolderManifest([file('a.html', 'htmL'), entry]),
      buildFolderManifest([file('b.html'), entry]),
      buildFolderManifest([file('a.html', 'html!'), entry]),
      buildFolderManifest(rows, { entry: 'a.html' }),
    ])
      expect(variant.rootHash).not.toBe(original.rootHash);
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
    expect(
      buildFolderManifest([file('index.html'), file('.well-known/a.json')], selection).manifest
    ).toHaveLength(2);
  });
});
