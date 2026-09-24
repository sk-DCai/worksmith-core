import { describe, expect, it } from 'vitest';
import {
  compareFolderPaths,
  encodeFolderManifest,
  FOLDER_ALWAYS_EXCLUDED,
  FOLDER_OUTPUT_LIMITS,
  folderManifestEntrySchema,
  folderManifestSchema,
  folderRelativePathSchema,
  folderSelectionSchema,
  folderVersionMetadataSchema,
} from '../src/entities/folder-artifact.js';
import {
  outputPreparationSchema,
  outputPublicationInputSchema,
  outputRegistrationReceiptSchema,
  outputStagePlanSchema,
} from '../src/entities/output-registration.js';

const member = (path: string, size = 1) => ({ path, size, contentHash: 'a'.repeat(64) });

describe('C4 protocol', () => {
  it('accepts compact folder preparations while refusing manifests and unavailable folder receipts', () => {
    const base = {
      producerAgentId: 'producer',
      productRunId: 'run',
      canonicalPath: '/granted/site',
      parent: { device: '1', inode: '2' },
      stagePath:
        '/private/output-registry/snapshots/folder-00000000-0000-0000-0000-000000000001.pending',
      predecessor: null,
      priorVersion: null,
      contentHash: 'a'.repeat(64),
      sizeBytes: 1,
      mimeType: 'text/html',
      entry: 'index.html',
      snapshotPath: 'snapshots/folder-00000000-0000-0000-0000-000000000001.folder',
    };
    const plan = { ...base, type: 'output-folder-stage-plan-v1' };
    const preparation = {
      ...base,
      type: 'output-folder-preparation-v1',
      stageIdentity: { device: '1', inode: '3' },
      history: { kind: 'retained' },
    };
    expect(outputStagePlanSchema.parse(plan)).toEqual(plan);
    expect(outputPreparationSchema.parse(preparation)).toEqual(preparation);
    expect(
      outputPreparationSchema.safeParse({ ...preparation, manifest: [member('index.html')] })
        .success
    ).toBe(false);
    const input = {
      type: 'output-publication-v1',
      kind: 'folder',
      entry: 'index.html',
      completionId: 'completion',
      targetPath: '/granted/site',
      sourceContentHash: base.contentHash,
      sourceSizeBytes: 1,
      mimeType: 'text/html',
      policy: { kind: 'create-only' },
    };
    expect(outputPublicationInputSchema.parse(input)).toEqual(input);
    const receipt = {
      kind: 'folder',
      entry: 'index.html',
      artifactId: 'artifact',
      taskId: 'task',
      version: 1,
      contentHash: base.contentHash,
      sizeBytes: 1,
      path: input.targetPath,
      mimeType: 'text/html',
      disposition: 'registered',
      history: { kind: 'retained' },
    };
    expect(outputRegistrationReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(
      outputRegistrationReceiptSchema.safeParse({ ...receipt, manifest: [member('index.html')] })
        .success
    ).toBe(false);
    expect(
      outputRegistrationReceiptSchema.safeParse({
        ...receipt,
        history: { kind: 'unavailable', reason: 'snapshot-size-limit' },
      }).success
    ).toBe(false);
  });
  it.each([
    '',
    '/index.html',
    'C:/site',
    'a\\b',
    'a//b',
    './a',
    'a/../b',
    'a/',
    '\0',
    '\ud800',
  ])('refuses ambiguous path %j', (path) =>
    expect(folderRelativePathSchema.safeParse(path).success).toBe(false));

  it('preserves Unicode, percent and query-looking filenames without URL interpretation', () => {
    for (const path of ['اردو/صفحہ.html', 'é.html', 'e\u0301.html', '%2e%2e.html', 'a?b#c'])
      expect(folderRelativePathSchema.parse(path)).toBe(path);
    expect(folderRelativePathSchema.safeParse('é'.repeat(513)).success).toBe(false);
    expect(folderRelativePathSchema.safeParse('a/'.repeat(32) + 'x').success).toBe(false);
    expect(folderRelativePathSchema.safeParse('a/'.repeat(31) + 'x').success).toBe(true);
  });

  it('uses scalar/UTF-8 order, including astral names, with no locale folding', () => {
    expect(['𐀀', '\ue000', 'a', 'A', 'é'].sort(compareFolderPaths)).toEqual([
      'A',
      'a',
      'é',
      '\ue000',
      '𐀀',
    ]);
    expect(compareFolderPaths('a', 'aa')).toBeLessThan(0);
  });

  it.each(FOLDER_ALWAYS_EXCLUDED)('never admits protected component %s', (name) => {
    expect(folderManifestEntrySchema.safeParse(member(`assets/${name}/secret`)).success).toBe(
      false
    );
    expect(folderSelectionSchema.safeParse({ includeDotfiles: [`${name}/secret`] }).success).toBe(
      false
    );
  });

  it('refuses duplicate, unsorted and file-as-parent manifests', () => {
    for (const rows of [
      [member('a'), member('a')],
      [member('b'), member('a')],
      [member('a'), member('a/b')],
    ])
      expect(folderManifestSchema.safeParse(rows).success).toBe(false);
  });

  it('refuses dotfile opt-ins for non-hidden files without silently changing the selection', () => {
    expect(folderSelectionSchema.safeParse({ includeDotfiles: ['assets/main.js'] }).success).toBe(
      false
    );
    expect(folderSelectionSchema.safeParse({ includeDotfiles: ['index.html'] }).success).toBe(
      false
    );
    expect(folderSelectionSchema.safeParse({ includeDotfiles: ['assets/.settings'] }).success).toBe(
      true
    );
    expect(
      folderSelectionSchema.safeParse({ includeDotfiles: ['.well-known/a.json'] }).success
    ).toBe(true);
  });

  it('enforces exact byte/file bounds without truncation', () => {
    const max = FOLDER_OUTPUT_LIMITS.fileBytes;
    expect(folderManifestEntrySchema.safeParse(member('a', max)).success).toBe(true);
    expect(folderManifestEntrySchema.safeParse(member('a', max + 1)).success).toBe(false);
    expect(
      folderManifestSchema.safeParse(Array.from({ length: 8 }, (_, i) => member(`${i}`, max)))
        .success
    ).toBe(true);
    expect(
      folderManifestSchema.safeParse(Array.from({ length: 9 }, (_, i) => member(`${i}`, max)))
        .success
    ).toBe(false);
    const many = Array.from({ length: 10_001 }, (_, i) => member(String(i).padStart(5, '0')));
    expect(folderManifestSchema.safeParse(many.slice(0, 10_000)).success).toBe(true);
    expect(folderManifestSchema.safeParse(many).success).toBe(false);
  });

  it('requires an included, nonempty explicit or default entry', () => {
    expect(folderSelectionSchema.parse({})).toEqual({ entry: 'index.html', includeDotfiles: [] });
    for (const manifest of [[member('other.html')], [member('index.html', 0)]])
      expect(
        folderVersionMetadataSchema.safeParse({
          format: 'worksmith.folder.v1',
          entry: 'index.html',
          manifest,
          rootHash: 'a'.repeat(64),
        }).success
      ).toBe(false);
  });

  it('pins the exact entry-bound JSON encoding', () => {
    expect(encodeFolderManifest('a"b.html', [member('a"b.html', 2)])).toBe(
      `["worksmith.folder.v1","a\\"b.html",[["a\\"b.html",2,"${'a'.repeat(64)}"]]]`
    );
  });
});
