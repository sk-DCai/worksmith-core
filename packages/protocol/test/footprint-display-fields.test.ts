import { describe, expect, it } from 'vitest';
import { artifactLedgerEntrySchema, channelMap, footprintSchema } from '../src/index.js';

/**
 * FOOTPRINT-HOVER-3: the run footprint summary's footprints and the artifact
 * ledger's rows may carry the display form of their path (`~/Documents/…`), so
 * the outputs card and the Files card never need the raw path to paint.
 */

const AT = '2026-10-01T09:00:00.000Z';
const footprint = {
  id: 'fp-leads',
  taskId: 'task-1',
  runId: 'run-1',
  agentId: 'cafe',
  target: '/Users/priya/Documents/leads.csv',
  scope: 'file' as const,
  connectionId: null,
  classification: 'created' as const,
  diffstat: null,
  approvalsAsked: 0,
  approvalsGranted: 0,
  createdAt: AT,
  updatedAt: AT,
};

const ledgerEntry = {
  artifactId: 'artifact-leads',
  taskId: 'task-1',
  agentId: 'cafe',
  taskTitle: 'Tidy the sales leads',
  name: 'leads.csv',
  mimeType: 'text/csv',
  path: '/Users/priya/Documents/leads.csv',
  sizeBytes: 64,
  contentHash: 'a'.repeat(64),
  version: 1,
  versionCount: 1,
  createdAt: AT,
  updatedAt: AT,
};

describe('a footprint’s display form', () => {
  it('rides the run summary, and stays optional', () => {
    expect(footprintSchema.parse(footprint)).not.toHaveProperty('targetDisplay');
    const parsed = channelMap.footprints.summaryForRun.response.parse({
      outputs: [{ ...footprint, targetDisplay: '~/Documents/leads.csv' }],
      sources: [],
      counts: { approvalsAsked: 0, approvalsGranted: 0 },
    });
    expect(parsed.outputs[0]?.targetDisplay).toBe('~/Documents/leads.csv');
  });

  it('is never empty', () => {
    expect(footprintSchema.safeParse({ ...footprint, targetDisplay: '' }).success).toBe(false);
  });
});

describe('an artifact ledger row’s display form', () => {
  it('rides the ledger page, and stays optional', () => {
    expect(artifactLedgerEntrySchema.parse(ledgerEntry)).not.toHaveProperty('pathDisplay');
    expect(
      artifactLedgerEntrySchema.parse({ ...ledgerEntry, pathDisplay: '~/Documents/leads.csv' })
        .pathDisplay
    ).toBe('~/Documents/leads.csv');
  });

  it('is never empty', () => {
    expect(artifactLedgerEntrySchema.safeParse({ ...ledgerEntry, pathDisplay: '' }).success).toBe(
      false
    );
  });
});

/** FOOTPRINT-HOVER-2 v1.2: each read model also carries the row's name beside its display form. */
describe('the label beside each display form', () => {
  it('rides the run summary and the ledger page, and is never empty', () => {
    expect(
      footprintSchema.parse({ ...footprint, targetDisplay: '~', labelDisplay: 'README' })
        .labelDisplay
    ).toBe('README');
    expect(footprintSchema.safeParse({ ...footprint, labelDisplay: '' }).success).toBe(false);
    expect(
      artifactLedgerEntrySchema.parse({ ...ledgerEntry, pathDisplay: '~', labelDisplay: '~' })
        .labelDisplay
    ).toBe('~');
    expect(artifactLedgerEntrySchema.safeParse({ ...ledgerEntry, labelDisplay: '' }).success).toBe(
      false
    );
  });
});
