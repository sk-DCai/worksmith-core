import { describe, expect, it } from 'vitest';
import { artifactRefSchema } from '../src/entities/artifact-ref.js';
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
  });
});
