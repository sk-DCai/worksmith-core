import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_DOCUMENT_MAX_BYTES,
  ARTIFACT_PREVIEW_MAX_BYTES,
  artifactContentSchema,
  artifactExtension,
  artifactPreviewMediaFor,
  artifactReadLimitFor,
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
          // W6: the edit base rides with the bytes, and only when the file may
          // actually be saved — a viewer that was never told it may edit cannot
          // assemble a save request, because it never received a base to send.
          contentHash: 'a'.repeat(64),
          editable: true,
        },
      })
    ).not.toThrow();
  });

  it('refuses a ready response that claims editability with no base hash', () => {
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
          contentHash: 'not-a-sha256',
          editable: true,
        },
      })
    ).toThrow();
  });

  it('carries a PARSED document with no bytes at all', () => {
    // The document arm's whole point: the renderer receives a projection, and
    // there is no `content` field it could be handed bytes through.
    const parsed = channel.response.parse({
      ok: true,
      value: {
        status: 'document',
        target: '/Users/jo/book.xlsx',
        byteLength: 91_000,
        document: {
          kind: 'workbook',
          truncated: false,
          sheets: [
            {
              name: 'Budget',
              rows: [
                ['Category', 'Planned'],
                ['Rent', 1800],
              ],
              formulas: [['B5', 'SUM(B2:B4)']],
              totalRows: 5,
              totalColumns: 2,
              truncated: false,
            },
          ],
        },
      },
    });
    expect(parsed).toMatchObject({ ok: true });
  });

  it('carries a PARSER refusal apart from a channel refusal', () => {
    // `encrypted` is a fact about the FILE; `too_large` on the other arm is a
    // fact about the channel. The panel says different things about each, so
    // they cannot share one status.
    const parsed = channel.response.parse({
      ok: true,
      value: {
        status: 'document_refused',
        target: '/Users/jo/locked.xlsx',
        reason: 'encrypted',
        byteLength: 4_096,
      },
    });
    expect(parsed).toMatchObject({ ok: true });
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
   * W6 gave the app real parsers, so the three formats that used to be
   * deliberately unreadable now read under the `document` encoding — meaning
   * main parses them and sends a bounded projection, and their BYTES never
   * reach the renderer. Everything we still have no reader for stays null and
   * routes to the open-with/reveal escape hatch.
   */
  it('opens the document formats it has a bounded parser for', () => {
    expect(artifactPreviewMediaFor('/Users/jo/book.xlsx')?.encoding).toBe('document');
    expect(artifactPreviewMediaFor('/Users/jo/report.pdf')?.encoding).toBe('document');
    expect(artifactPreviewMediaFor('/Users/jo/letter.docx')?.encoding).toBe('document');
  });

  it('will not open a format we have no reader for', () => {
    // `.pptx` in particular: there is no presentation reader, and the honest
    // answer for one is the escape hatch (plan §7 W6 acceptance 3).
    expect(artifactPreviewMediaFor('/Users/jo/deck.pptx')).toBeNull();
    expect(artifactPreviewMediaFor('/Users/jo/archive.zip')).toBeNull();
    expect(artifactPreviewMediaFor('/Users/jo/legacy.doc')).toBeNull();
  });

  it('gives a document a bigger read ceiling than the byte preview', () => {
    // The two ceilings answer different questions: a text preview's bytes cross
    // to the renderer (a transport bound), a document's never do (a parse bound).
    expect(artifactReadLimitFor('/Users/jo/book.xlsx')).toBe(ARTIFACT_DOCUMENT_MAX_BYTES);
    expect(artifactReadLimitFor('/Users/jo/notes.md')).toBe(ARTIFACT_PREVIEW_MAX_BYTES);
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
