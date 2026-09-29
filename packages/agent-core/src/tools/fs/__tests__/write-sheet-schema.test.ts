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

  it('accepts null in a style grid as "no style", the same as a missing entry', () => {
    const input = {
      path: '/work/cafe-sales.xlsx',
      rows: [
        ['Day', 'Coffees', 'Takings'],
        ['Monday', 42, 126.5],
        ['Total', { formula: 'SUM(B2:B2)' }],
      ],
      styles: [{ bold: true }, { numberFormat: '£#,##0.00' }],
      cellStyles: [
        [0, 0, 0],
        [null, null, 1],
        [0, null, null],
      ],
    };
    const parsed = writeSheetInputSchema.safeParse(input);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const [sheet] = sheetWorkbook(parsed.data).sheets;
    expect(sheet && hasValidSheetLayout(sheet)).toBe(true);
    // A null past a short row's end names no cell, so it is as harmless as a missing entry.
    expect(hasValidSheetLayout({ rows: [[1]], cellStyles: [[null, null], [null]] })).toBe(true);
  });

  it('still refuses an out-of-range index beside nulls, and anything else that is not an index', () => {
    expect(
      hasValidSheetLayout({ rows: [[1, 2]], styles: [{}], cellStyles: [[null, 1]] })
    ).toBe(false);
    expect(hasValidSheetLayout({ rows: [[1]], styles: [{}], cellStyles: [[null, 0]] })).toBe(
      false
    );
    const base = { path: '/work/a.xlsx', rows: [[1]], styles: [{}] };
    for (const entry of ['0', -1, 0.5, false, {}]) {
      expect(writeSheetInputSchema.safeParse({ ...base, cellStyles: [[entry]] }).success).toBe(
        false
      );
    }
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
