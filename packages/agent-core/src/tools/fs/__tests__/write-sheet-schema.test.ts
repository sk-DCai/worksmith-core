import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  hasMisplacedSheetLayout,
  hasValidSheetLayout,
  sheetWorkbook,
  writeSheetInputSchema,
} from '../write-sheet-schema.js';

describe('spreadsheet authoring schema', () => {
  it('keeps a strict object root and bounded vendor presentation fields', () => {
    expect(writeSheetInputSchema).toBeInstanceOf(z.ZodObject);
    const base = { path: '/work/budget.xlsx', rows: [[1]] };
    expect(writeSheetInputSchema.safeParse({ ...base, unexpected: true }).success).toBe(false);
    expect(
      writeSheetInputSchema.safeParse({ ...base, styles: [{ numberFormat: 'x'.repeat(256) }] })
        .success
    ).toBe(false);
    expect(writeSheetInputSchema.safeParse({ ...base, columnWidths: [256] }).success).toBe(false);
    expect(
      writeSheetInputSchema.safeParse({ ...base, frozen: { rows: -1, columns: 0 } }).success
    ).toBe(false);
  });

  it('preserves presentation in both single-sheet and multiple-sheet inputs', () => {
    const presentation = {
      styles: [{ bold: true }],
      cellStyles: [[0]],
      columnWidths: [20],
      frozen: { rows: 1, columns: 0 },
    };
    const single = sheetWorkbook({
      path: '/work/a.xlsx',
      sheetName: 'Budget',
      rows: [[1]],
      ...presentation,
    });
    const multiple = sheetWorkbook({
      path: '/work/a.xlsx',
      sheets: [{ name: 'Budget', rows: [[1]], ...presentation }],
    });
    expect(single).toEqual(multiple);
    expect(single.sheets[0]).toMatchObject(presentation);
  });

  it('refuses unresolved indexes and layout extending past the actual cells', () => {
    expect(hasValidSheetLayout({ rows: [[1]], cellStyles: [[0]] })).toBe(false);
    expect(hasValidSheetLayout({ rows: [[1]], styles: [{}], cellStyles: [[1]] })).toBe(false);
    expect(hasValidSheetLayout({ rows: [[1]], styles: [{}], cellStyles: [[0, 0]] })).toBe(false);
    expect(hasValidSheetLayout({ rows: [[1]], columnWidths: [12, 12] })).toBe(false);
    expect(hasValidSheetLayout({ rows: [[1]], frozen: { rows: 2, columns: 0 } })).toBe(false);
    expect(
      hasValidSheetLayout({ rows: [[1, 2], [3]], styles: [{ bold: true }], cellStyles: [[0]] })
    ).toBe(true);
  });

  it('detects top-level presentation that would otherwise disappear in multi-sheet form', () => {
    expect(
      hasMisplacedSheetLayout({ path: '/work/a.xlsx', sheets: [{ rows: [[1]] }], styles: [{}] })
    ).toBe(true);
    expect(
      hasMisplacedSheetLayout({ path: '/work/a.xlsx', sheets: [{ rows: [[1]], styles: [{}] }] })
    ).toBe(false);
  });
});
