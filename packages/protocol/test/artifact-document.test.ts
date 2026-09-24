import { describe, expect, it } from 'vitest';
import { taskOutputManifestSchema } from '../src/entities/agent-workspace.js';
import { artifactRefSchema, strictArtifactRefSchema } from '../src/entities/artifact-ref.js';
import { artifactLedgerEntrySchema } from '../src/ipc/artifact-document.js';

describe('C4 legacy renderer compatibility', () => {
  it('keeps old file-reference payloads byte-for-byte unchanged after parsing', () => {
    const file = {
      id: 'artifact-file',
      taskId: 'task',
      path: '/outputs/report.pdf',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 42,
      contentHash: 'a'.repeat(64),
      createdAt: '2026-09-24T00:00:00.000Z',
    };
    expect(artifactRefSchema.parse(file)).toEqual(file);
    expect(strictArtifactRefSchema.parse(file)).toEqual(file);
    expect(strictArtifactRefSchema.safeParse({ ...file, extra: true }).success).toBe(false);
    const folder = {
      ...file,
      kind: 'folder',
      path: '/outputs/site',
      root: '/outputs/site',
      sizeBytes: 1,
      rootHash: file.contentHash,
      entry: 'index.html',
      manifest: [{ path: 'index.html', size: 1, contentHash: 'b'.repeat(64) }],
    };
    expect(strictArtifactRefSchema.parse(folder)).toEqual(folder);
    expect(strictArtifactRefSchema.safeParse({ ...folder, extra: true }).success).toBe(false);
    const workspace = {
      schemaVersion: 1,
      agentId: 'agent',
      taskId: file.taskId,
      runId: 'run',
      chatScopeId: 'chat',
      updatedAt: file.createdAt,
      outputs: [file, { ...folder, id: 'artifact-folder' }],
    };
    expect(taskOutputManifestSchema.parse(workspace)).toEqual(workspace);
    expect(taskOutputManifestSchema.safeParse({ ...workspace, extra: true }).success).toBe(false);
    for (const malformed of [
      { ...folder, root: '/different' },
      { ...folder, manifest: [] },
      { ...folder, entry: 'missing.html' },
      { ...folder, manifest: [{ ...folder.manifest[0], extra: true }] },
      { ...folder, extra: true },
      { ...file, extra: true },
    ]) {
      expect(
        taskOutputManifestSchema.safeParse({ ...workspace, outputs: [malformed] }).success
      ).toBe(false);
    }
  });

  it('keeps old renderer-shaped file ledger entries without requiring new fields', () => {
    const file = {
      artifactId: 'artifact-file',
      taskId: 'task',
      agentId: 'producer',
      taskTitle: 'Report',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      path: '/outputs/report.pdf',
      sizeBytes: 42,
      contentHash: 'a'.repeat(64),
      version: 1,
      versionCount: 1,
      createdAt: '2026-09-24T00:00:00.000Z',
      updatedAt: '2026-09-24T00:00:00.000Z',
    };
    expect(artifactLedgerEntrySchema.parse(file)).toEqual(file);
    const folder = { ...file, kind: 'folder', entry: 'index.html' };
    expect(artifactLedgerEntrySchema.parse(folder)).toEqual(folder);
    expect(artifactLedgerEntrySchema.safeParse({ ...folder, manifest: [] }).success).toBe(false);
    expect(artifactLedgerEntrySchema.safeParse({ ...file, entry: 'index.html' }).success).toBe(
      false
    );
    expect(artifactLedgerEntrySchema.safeParse({ ...file, kind: 'folder' }).success).toBe(false);
  });
});
