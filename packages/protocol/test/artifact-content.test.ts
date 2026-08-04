import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_PREVIEW_MAX_BYTES,
  artifactContentSchema,
  artifactExtension,
  artifactPreviewMediaFor,
  channelMap,
  RUNTIME_LIMITS,
} from '../src/index.js';

/**
 * `footprints.readArtifact` is the only channel that carries file bytes into the
 * renderer, so its wire shape is pinned here: the request cannot express
 * anything but a task + a target, the response can express a NAMED refusal (the
 * panel has to say why), and the preview ceiling has to fit the transport.
 */

const channel = channelMap.footprints.readArtifact;

describe('the readArtifact request', () => {
  it('takes a task and a target and nothing else', () => {
    expect(() =>
      channel.request.parse({ taskId: 'task-1', target: '/Users/jo/q3.csv' })
    ).not.toThrow();
  });

  it('rejects a request that smuggles extra fields', () => {
    expect(() =>
      channel.request.parse({
        taskId: 'task-1',
        target: '/Users/jo/q3.csv',
        encoding: 'base64',
      })
    ).toThrow();
  });

  it('rejects an empty target', () => {
    expect(() => channel.request.parse({ taskId: 'task-1', target: '' })).toThrow();
  });
});

describe('the readArtifact response', () => {
  it('carries text bytes with the size of the real file', () => {
    expect(() =>
      channel.response.parse({
        ok: true,
        value: {
          status: 'ready',
          target: '/Users/jo/q3.csv',
          encoding: 'utf8',
          mediaType: 'text/csv',
          byteLength: 26,
          content: 'Month,Amount\nJuly,1200\n',
        },
      })
    ).not.toThrow();
  });

  it('carries a named refusal as a SUCCESSFUL response', () => {
    const parsed = channel.response.parse({
      ok: true,
      value: {
        status: 'refused',
        target: '/etc/passwd',
        reason: 'not_in_task',
        byteLength: null,
        limitBytes: ARTIFACT_PREVIEW_MAX_BYTES,
      },
    });
    expect(parsed).toMatchObject({ ok: true, value: { reason: 'not_in_task' } });
  });

  it('refuses to describe a reason it does not have vocabulary for', () => {
    expect(() =>
      channel.response.parse({
        ok: true,
        value: {
          status: 'refused',
          target: '/Users/jo/q3.csv',
          reason: 'because-i-said-so',
          byteLength: null,
          limitBytes: ARTIFACT_PREVIEW_MAX_BYTES,
        },
      })
    ).toThrow();
  });

  it('cannot claim a byteLength past the preview ceiling', () => {
    expect(() =>
      artifactContentSchema.parse({
        status: 'ready',
        target: '/Users/jo/big.csv',
        encoding: 'utf8',
        mediaType: 'text/csv',
        byteLength: ARTIFACT_PREVIEW_MAX_BYTES + 1,
        content: 'x',
      })
    ).toThrow();
  });

  it('keeps a ceiling-sized base64 payload inside the transport response cap', () => {
    // 3 bytes -> 4 chars, so the widest content a ceiling-sized file can make.
    const widestContent = Math.ceil(ARTIFACT_PREVIEW_MAX_BYTES / 3) * 4;
    const envelopeOverhead = 256;
    expect(widestContent + envelopeOverhead).toBeLessThan(RUNTIME_LIMITS.responseBytes);
  });
});

describe('artifactPreviewMediaFor — what we will open at all', () => {
  it('reads the delimited text a run actually writes as a spreadsheet', () => {
    expect(artifactPreviewMediaFor('/Users/jo/E2E-Q3-expenses.csv')).toEqual({
      encoding: 'utf8',
      mediaType: 'text/csv',
    });
    expect(artifactPreviewMediaFor('/Users/jo/data.tsv')?.mediaType).toBe(
      'text/tab-separated-values'
    );
  });

  it('reads documents as text and images as base64', () => {
    expect(artifactPreviewMediaFor('/Users/jo/notes.md')).toEqual({
      encoding: 'utf8',
      mediaType: 'text/markdown',
    });
    expect(artifactPreviewMediaFor('/Users/jo/chart.PNG')).toEqual({
      encoding: 'base64',
      mediaType: 'image/png',
    });
  });

  /*
   * The agent's only file tools take a TEXT `contents` string, so it cannot
   * author a binary workbook, and nothing in this repo parses one. Claiming
   * otherwise is exactly the defect D2 names, so these stay unreadable and the
   * panel keeps its honest "can't preview this yet" state.
   */
  it('will not open a format we have no reader for', () => {
    expect(artifactPreviewMediaFor('/Users/jo/book.xlsx')).toBeNull();
    expect(artifactPreviewMediaFor('/Users/jo/report.pdf')).toBeNull();
    expect(artifactPreviewMediaFor('/Users/jo/letter.docx')).toBeNull();
    expect(artifactPreviewMediaFor('/Users/jo/archive.zip')).toBeNull();
  });

  it('excludes svg from the image arm — it is markup, not a bitmap', () => {
    expect(artifactPreviewMediaFor('/Users/jo/logo.svg')).toBeNull();
  });

  it('has no extension to go on for a bare name', () => {
    expect(artifactExtension('/Users/jo/Makefile')).toBe('');
    expect(artifactPreviewMediaFor('/Users/jo/Makefile')).toBeNull();
  });

  it('is not fooled by a dot in a directory name', () => {
    expect(artifactExtension('/Users/jo/v1.2/notes')).toBe('');
  });
});
