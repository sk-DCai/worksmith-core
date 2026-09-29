// The `fs.write_sheet` tool contract, proven against fakes: agent-core never
// touches disk or a serializer, so these assert the SHAPE the tool guarantees —
// what it validates, which port it calls with what, what it returns, and that its
// result survives the transcript sanitizer without being blanked.

import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import type { Result } from '../../../shared/result.js';
import {
  sanitizeDurableModelValue,
  sanitizePublicModelValue,
} from '../../../turn-loop/model-step-sanitizer.js';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import type {
  FileSnapshot,
  FileStat,
  FileWorkspaceError,
  FileWorkspacePort,
} from '../file-workspace-port.js';
import { buildFsTools, MAX_SHEET_CELLS } from '../fs-tools.js';
import type {
  SpreadsheetAuthorPort,
  SpreadsheetWorkbook,
  SpreadsheetWriteOutcome,
} from '../spreadsheet-author-port.js';

const HOME = '/Users/casey';
const GRANT: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Work',
  read: true,
  write: true,
  grantedAt: '2026-08-10T00:00:00.000Z',
};

const notImplemented = async (): Promise<never> => {
  throw new Error('not used by fs.write_sheet');
};

/** A port that only resolves grants; the sheet tool touches nothing else on it. */
function makePort(): FileWorkspacePort {
  return {
    async resolveWithinGrant(path, grants) {
      if (path.split('/').includes('..')) return null;
      return grants.some((g) => path === g.path || path.startsWith(`${g.path}/`)) ? path : null;
    },
    readFile: notImplemented as unknown as FileWorkspacePort['readFile'],
    readSnapshot: notImplemented as unknown as (
      path: string
    ) => Promise<Result<FileSnapshot, FileWorkspaceError>>,
    writeFile: notImplemented as unknown as FileWorkspacePort['writeFile'],
    statFile: notImplemented as unknown as (
      path: string
    ) => Promise<Result<FileStat, FileWorkspaceError>>,
    listDirectory: notImplemented as unknown as FileWorkspacePort['listDirectory'],
    walkFiles: notImplemented as unknown as FileWorkspacePort['walkFiles'],
  };
}

interface RecordedCall {
  readonly path: string;
  readonly workbook: SpreadsheetWorkbook;
  readonly expectedContentHash?: string | null;
}

/** A fake author that records what it was asked to write and answers a canned outcome. */
function makeAuthor(
  outcome: Result<SpreadsheetWriteOutcome, FileWorkspaceError> = {
    ok: true,
    value: {
      created: true,
      bytesWritten: 2879,
      contentHash: 'hash-of-the-real-bytes',
      previousContents: null,
    },
  }
): { readonly port: SpreadsheetAuthorPort; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    port: {
      async writeXlsx(path, workbook, options) {
        calls.push({
          path,
          workbook,
          ...(options?.precondition === undefined
            ? {}
            : { expectedContentHash: options.precondition.expectedContentHash }),
        });
        return outcome;
      },
    },
  };
}

type Executable = { readonly execute: (input: unknown) => Promise<unknown> };

function sheetTool(author?: SpreadsheetAuthorPort) {
  const tools = buildFsTools({
    port: makePort(),
    grants: [GRANT],
    homeDir: HOME,
    ...(author === undefined ? {} : { spreadsheetAuthor: author }),
  });
  return { tools, tool: tools['fs.write_sheet'] as unknown as Executable | undefined };
}

describe('fs.write_sheet — presence', () => {
  it('is NOT built when no author port is injected', () => {
    const { tools, tool } = sheetTool();
    expect(tool).toBeUndefined();
    // The other five are unaffected.
    expect(Object.keys(tools).sort()).toEqual([
      'fs.edit',
      'fs.list',
      'fs.read',
      'fs.search',
      'fs.write',
    ]);
  });

  it('is built when an author port is injected, judged as a file write', () => {
    const { tools } = sheetTool(makeAuthor().port);
    expect(Object.keys(tools)).toContain('fs.write_sheet');
    expect(getGatedToolMetadata(tools['fs.write_sheet'])).toMatchObject({
      permissionKey: 'fs.write',
      riskProfile: 'medium',
    });
  });
});

describe('fs.write_sheet — the approval card names the real artifact', () => {
  it('offers to CREATE a spreadsheet by name when the target does not exist', () => {
    const { tools } = sheetTool(makeAuthor().port);
    const summary = getGatedToolMetadata(tools['fs.write_sheet'])?.summarize(
      { path: '/Users/casey/Work/q3.xlsx' },
      { targetExists: false }
    );
    // Says "spreadsheet" and the file name — never a generic "file".
    expect(summary?.question).toContain('Create a spreadsheet q3.xlsx');
    expect(summary?.riskProfile).toBe('medium');
  });

  it('reclassifies to a destructive overwrite when the sheet already exists', () => {
    const { tools } = sheetTool(makeAuthor().port);
    const summary = getGatedToolMetadata(tools['fs.write_sheet'])?.summarize(
      { path: '/Users/casey/Work/q3.xlsx' },
      { targetExists: true }
    );
    expect(summary?.question).toContain('Replace the existing spreadsheet q3.xlsx');
    expect(summary?.question).toContain('current contents will be lost');
    // The same escalation a text overwrite gets, so a sheet author cannot be the
    // bypass around the overwrite gate.
    expect(summary?.riskProfile).toBe('high');
    expect(summary?.permissionKey).toBe('fs.overwrite');
  });
});

describe('fs.write_sheet — refusals that read no disk', () => {
  it('refuses a path that does not end in .xlsx, before resolving the grant', async () => {
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    const result = (await tool?.execute({
      path: '/Users/casey/Work/expenses.csv',
      rows: [['a', 'b']],
    })) as { ok: boolean; error?: { code: string; message: string } };
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('spreadsheet_path_not_xlsx'));
    // Nothing was authored.
    expect(author.calls).toHaveLength(0);
  });

  it('refuses a spreadsheet with more cells than the cap', async () => {
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    const wideRow = Array.from({ length: 1000 }, (_, i) => i);
    const rows = Array.from({ length: 201 }, () => wideRow); // 201_000 > MAX_SHEET_CELLS
    expect(201 * 1000).toBeGreaterThan(MAX_SHEET_CELLS);
    const result = (await tool?.execute({
      path: '/Users/casey/Work/big.xlsx',
      rows,
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('spreadsheet_too_large'));
    expect(author.calls).toHaveLength(0);
  });

  it('refuses a path outside every grant', async () => {
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    const result = (await tool?.execute({
      path: '/Users/casey/Private/secret.xlsx',
      rows: [['a']],
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('out_of_grant'));
    expect(author.calls).toHaveLength(0);
  });
});

describe('fs.write_sheet — the authoring call', () => {
  it('passes the resolved path and the cell grid to the author, and returns the outcome', async () => {
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    const result = (await tool?.execute({
      path: '/Users/casey/Work/q3.xlsx',
      sheetName: 'Q3',
      rows: [
        ['Item', 'Cost'],
        ['Widgets', 1200.5],
        ['Total', { formula: 'SUM(B2:B2)' }],
        [null, true],
      ],
    })) as {
      ok: boolean;
      path?: string;
      created?: boolean;
      bytesWritten?: number;
      format?: string;
    };

    expect(result).toEqual({
      ok: true,
      path: '/Users/casey/Work/q3.xlsx',
      created: true,
      bytesWritten: 2879,
      format: 'xlsx',
    });
    expect(author.calls).toHaveLength(1);
    expect(author.calls[0]?.path).toBe('/Users/casey/Work/q3.xlsx');
    // The JSON types are preserved cell-for-cell — a number stays a number, a
    // formula stays a formula, null stays an empty cell.
    expect(author.calls[0]?.workbook).toEqual({
      sheets: [
        {
          name: 'Q3',
          rows: [
            ['Item', 'Cost'],
            ['Widgets', 1200.5],
            ['Total', { formula: 'SUM(B2:B2)' }],
            [null, true],
          ],
        },
      ],
    });
  });

  it('carries EVERY sheet of a multi-sheet call through to the author', async () => {
    // W6. The single-sheet shape made a round trip impossible: read a workbook,
    // change one cell, write it back, and every tab but the first was gone —
    // the documented destroys-sheets pathology. This is the fix's contract.
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    await tool?.execute({
      path: '/Users/casey/Work/book.xlsx',
      sheets: [
        { name: 'Summary', rows: [['Total', { formula: 'SUM(Data!B:B)' }]] },
        {
          name: 'Data',
          rows: [
            ['Item', 'Cost'],
            ['Widgets', 12],
          ],
        },
      ],
    });
    expect(author.calls[0]?.workbook.sheets.map((sheet) => sheet.name)).toEqual([
      'Summary',
      'Data',
    ]);
    expect(author.calls[0]?.workbook.sheets[1]?.rows).toEqual([
      ['Item', 'Cost'],
      ['Widgets', 12],
    ]);
  });

  it('refuses a call that gives both `rows` and `sheets`, or neither', async () => {
    // The two forms are alternatives, not layers: a call carrying both would
    // leave the tool choosing which one the caller meant.
    //
    // Enforced in `execute` rather than in the schema. A `.refine()` here turns
    // the input into a `ZodEffects` and breaks tool-set construction outright —
    // see `tool-schema-shape.test.ts` — and an authored refusal is what the
    // model can act on anyway, where a validation failure is opaque to it.
    const author = makeAuthor();
    const { tool } = sheetTool(author.port);
    const both = (await tool?.execute({
      path: '/Users/casey/Work/book.xlsx',
      rows: [['a']],
      sheets: [{ rows: [['a']] }],
    })) as { ok: boolean; error?: { code: string } };
    expect(both.ok).toBe(false);
    expect(both.error?.code).toBe('invalid_input');

    const neither = (await tool?.execute({ path: '/Users/casey/Work/book.xlsx' })) as {
      ok: boolean;
    };
    expect(neither.ok).toBe(false);
    // Neither call reached the author, so nothing was written on either path.
    expect(author.calls).toHaveLength(0);
  });

  it('surfaces an author failure honestly rather than faking success', async () => {
    const author = makeAuthor({
      ok: false,
      error: createSafeToolError('spreadsheet_author_failed'),
    });
    const { tool } = sheetTool(author.port);
    const result = (await tool?.execute({
      path: '/Users/casey/Work/broken.xlsx',
      rows: [['a']],
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('spreadsheet_author_failed'));
  });
});

describe('fs.write_sheet — the result survives the transcript sanitizer', () => {
  // A tool result lands in the transcript under the `output` replay key, so the
  // result is tested the way it is actually stored.
  const result = {
    ok: true as const,
    path: '/Users/casey/Work/q3.xlsx',
    created: true,
    bytesWritten: 2879,
    format: 'xlsx' as const,
  };

  it('is preserved verbatim in the durable (replay) pass', () => {
    // The durable store must be able to replay the exact call, so the whole
    // result — path included — survives byte-for-byte.
    expect(sanitizeDurableModelValue({ output: result })).toEqual({ output: result });
  });

  it('keeps its outcome fields — none blanked to [REDACTED] — in the public pass', () => {
    const sanitized = (sanitizePublicModelValue({ output: result }) as { output: typeof result })
      .output;
    // The outcome the transcript needs is intact.
    expect(sanitized.ok).toBe(true);
    expect(sanitized.created).toBe(true);
    expect(sanitized.bytesWritten).toBe(2879);
    expect(sanitized.format).toBe('xlsx');
    // No field is hit by the bulk-content rule (body/contents/data/raw), which is
    // the trap the fs.search result once fell into. The private PATH is redacted
    // to [REDACTED_PATH] — that is the intended public-transcript rule for every
    // tool result, text or binary — but nothing is blanked to a bare [REDACTED].
    expect(JSON.stringify(sanitized)).not.toContain('"[REDACTED]"');
    expect(sanitized.format).not.toBe('[REDACTED]');
  });

  it('would blank a bulk-content field name — the trap the result field avoids', () => {
    // Proof the trap is real: had the result echoed the sheet bytes under a
    // `data` field, the public pass WOULD blank it. The real result names its
    // fields so this never happens while `format` still renders.
    const sanitized = sanitizePublicModelValue({
      output: { data: 'sheet-bytes', format: 'xlsx' },
    }) as {
      output: { data: string; format: string };
    };
    expect(sanitized.output.data).toBe('[REDACTED]');
    expect(sanitized.output.format).toBe('xlsx');
  });
});

describe('fs.write_sheet — presentation and calculation notice', () => {
  it('passes sheet-local presentation and exposes the missing-calculation notice through sanitization', async () => {
    const notice =
      "values will calculate when the file is opened; Worksmith couldn't recalculate it";
    const author = makeAuthor({
      ok: true,
      value: {
        created: true,
        bytesWritten: 12,
        contentHash: 'final-hash',
        previousContents: null,
        notice,
      },
    });
    const presentation = {
      styles: [{ bold: true }],
      cellStyles: [[0]],
      columnWidths: [20],
      frozen: { rows: 1, columns: 0 },
    };
    const result = await sheetTool(author.port).tool?.execute({
      path: '/Users/casey/Work/budget.xlsx',
      rows: [[1]],
      ...presentation,
    });
    expect(author.calls[0]?.workbook.sheets[0]).toMatchObject(presentation);
    expect(result).toMatchObject({ ok: true, notice });
    expect(sanitizePublicModelValue(result)).toMatchObject({ notice });
    expect(sanitizeDurableModelValue(result)).toMatchObject({ notice });
  });

  it('hands a style grid with null gaps to the author instead of refusing it', async () => {
    const author = makeAuthor();
    const presentation = {
      styles: [{ bold: true }, { numberFormat: '£#,##0.00' }],
      cellStyles: [
        [0, 0],
        [null, 1],
      ],
    };
    const result = await sheetTool(author.port).tool?.execute({
      path: '/Users/casey/Work/cafe-sales.xlsx',
      rows: [
        ['Day', 'Takings'],
        ['Monday', 126.5],
      ],
      ...presentation,
    });
    expect(result).toMatchObject({ ok: true });
    expect(author.calls[0]?.workbook.sheets[0]).toMatchObject(presentation);
  });

  it.each([
    { rows: [[1]], cellStyles: [[0]] },
    { rows: [[1]], styles: [{}], cellStyles: [[1]] },
    { rows: [[1, 2]], styles: [{}], cellStyles: [[null, 1]] },
    { rows: [[1]], frozen: { rows: 2, columns: 0 } },
    { sheets: [{ rows: [[1]] }], styles: [{}] },
  ])('returns the canonical refusal for an invalid layout before calling the author', async (layout) => {
    const author = makeAuthor();
    const result = await sheetTool(author.port).tool?.execute({
      path: '/Users/casey/Work/budget.xlsx',
      ...layout,
    });
    expect(result).toEqual({ ok: false, error: createSafeToolError('spreadsheet_layout_invalid') });
    expect(author.calls).toEqual([]);
  });

  it('explicitly refuses 1904 through the execute path before calling the author', async () => {
    const author = makeAuthor();
    const result = await sheetTool(author.port).tool?.execute({
      path: '/Users/casey/Work/dates.xlsx',
      rows: [[1]],
      date1904: true,
    });
    expect(result).toEqual({
      ok: false,
      error: createSafeToolError('spreadsheet_epoch_unsupported'),
    });
    expect(author.calls).toEqual([]);
  });
});
