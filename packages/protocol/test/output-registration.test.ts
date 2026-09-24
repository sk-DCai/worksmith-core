import { describe, expect, it } from 'vitest';
import {
  outputPreparationSchema,
  outputPublicationInputSchema,
  outputRegistrationReceiptSchema,
  outputStagePlanSchema,
  outputVersionReferenceSchema,
} from '../src/entities/output-registration.js';

const hash = 'a'.repeat(64);
const reference = { artifactId: 'artifact-1', version: 1, contentHash: hash };
const identity = { device: '1', inode: '2', sizeBytes: 3, modifiedNs: '4', changedNs: '5' };
const preparation = {
  type: 'output-preparation-v1',
  producerAgentId: 'agent-1',
  productRunId: 'run-1',
  canonicalPath: '/grant/report.txt',
  parent: { device: '1', inode: '3' },
  stagePath: '/grant/.stage-1',
  stageIdentity: identity,
  predecessor: null,
  priorVersion: null,
  contentHash: hash,
  sizeBytes: 3,
  mimeType: 'text/plain',
  snapshotPath: `snapshots/${hash}.bytes`,
  history: { kind: 'retained' },
};
const input = {
  type: 'output-publication-v1',
  completionId: 'completion-1',
  targetPath: '/grant/report.txt',
  sourceContentHash: hash,
  sourceSizeBytes: 3,
  mimeType: 'text/plain',
  policy: { kind: 'versioned-publish' },
};

describe('private output persistence schemas', () => {
  it('requires an exact immutable version and rejects unknown authority fields', () => {
    expect(outputVersionReferenceSchema.parse(reference)).toEqual(reference);
    for (const invalid of [
      { ...reference, version: 0 },
      { ...reference, version: 1.5 },
      { ...reference, contentHash: 'not-a-sha256' },
      { ...reference, mayRead: true },
    ])
      expect(outputVersionReferenceSchema.safeParse(invalid).success).toBe(false);
    expect(outputPublicationInputSchema.safeParse({ ...input, writerFinished: true }).success).toBe(
      false
    );
  });

  it('keeps explicit publication conditions distinct and accepts Unicode path spelling', () => {
    for (const policy of [
      { kind: 'versioned-publish' },
      { kind: 'create-only' },
      { kind: 'expected-version', version: reference },
      { kind: 'expected-hash', contentHash: hash },
    ])
      expect(
        outputPublicationInputSchema.parse({ ...input, targetPath: '/grant/رپورٹ.txt', policy })
          .policy
      ).toEqual(policy);
    expect(
      outputPublicationInputSchema.safeParse({ ...input, targetPath: 'relative.txt' }).success
    ).toBe(false);
    expect(
      outputPublicationInputSchema.safeParse({
        ...input,
        policy: { kind: 'create-only', overwrite: true },
      }).success
    ).toBe(false);
  });

  it('requires an exact UUID pending name in the frozen target directory before ownership exists', () => {
    const plan = {
      type: 'output-stage-plan-v1',
      producerAgentId: 'agent-1',
      productRunId: 'run-1',
      canonicalPath: preparation.canonicalPath,
      parent: preparation.parent,
      stagePath: '/grant/output-00000000-0000-0000-0000-000000000001.pending',
      predecessor: null,
      priorVersion: null,
      contentHash: hash,
      sizeBytes: 3,
      mimeType: 'text/plain',
      mode: 0o644,
    };
    expect(outputStagePlanSchema.parse(plan)).toEqual(plan);
    for (const invalid of [
      { ...plan, stagePath: '/grant/foreign.txt' },
      { ...plan, stagePath: '/foreign/output-00000000-0000-0000-0000-000000000001.pending' },
      { ...plan, stagePath: '/grant/output-------------------------------------.pending' },
      { ...plan, ownership: identity },
      { ...plan, mode: 0o1000 },
    ])
      expect(outputStagePlanSchema.safeParse(invalid).success).toBe(false);
  });

  it('binds retained history and staging metadata to the exact published bytes', () => {
    expect(outputPreparationSchema.parse(preparation)).toEqual(preparation);
    for (const invalid of [
      { ...preparation, snapshotPath: '../escape' },
      { ...preparation, snapshotPath: `snapshots/${'b'.repeat(64)}.bytes` },
      { ...preparation, snapshotPath: null },
      { ...preparation, stageIdentity: { ...identity, sizeBytes: 4 } },
      { ...preparation, stagePath: '/grant/../foreign/stage' },
    ])
      expect(outputPreparationSchema.safeParse(invalid).success).toBe(false);
    const unavailable = {
      ...preparation,
      snapshotPath: null,
      history: { kind: 'unavailable', reason: 'snapshot-size-limit' },
    };
    expect(outputPreparationSchema.parse(unavailable)).toEqual(unavailable);
  });

  it('makes missing historical bytes explicit in persisted receipts', () => {
    const receipt = {
      ...reference,
      taskId: 'task-1',
      path: '/grant/report.txt',
      sizeBytes: 3,
      mimeType: null,
      history: { kind: 'unavailable', reason: 'legacy-bytes-unavailable' },
      disposition: 'unchanged',
    };
    expect(outputRegistrationReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(outputRegistrationReceiptSchema.safeParse({ ...receipt, history: null }).success).toBe(
      false
    );
  });
});
