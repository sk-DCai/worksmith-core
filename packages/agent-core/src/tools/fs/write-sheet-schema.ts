import { z } from 'zod';
import type { SpreadsheetSheet, SpreadsheetWorkbook } from './spreadsheet-author-port.js';

/**
 * The bounds on ONE `fs.write_sheet` call. A spreadsheet's cost is not named by
 * a single byte count the way a text write's is — it is rows × columns of
 * structured cells — so each dimension that can run away is capped, and the
 * multiplicative bound ({@link MAX_SHEET_CELLS}) is the one that actually stops
 * a small row count with an enormous width, or the reverse. Everything past a
 * cap is REFUSED with an authored sentence, never silently trimmed into a sheet
 * that looks whole.
 */
export const MAX_SHEET_ROWS = 100_000;
export const MAX_SHEET_COLUMNS = 1_000;
/** Total cells one workbook may hold; bounds serialization work regardless of shape. */
export const MAX_SHEET_CELLS = 200_000;
/** Most tabs one authored workbook may carry. */
export const MAX_SHEET_TABS = 64;
/** Excel's own hard limit on the characters in one cell. */
export const MAX_CELL_TEXT = 32_767;
/** A formula expression, without its leading `=`. */
export const MAX_FORMULA_LENGTH = 8_192;
/** Excel's own hard limit on a sheet-tab name. */
export const MAX_SHEET_NAME = 31;
/** The same path ceiling every fs tool applies. */
const MAX_PATH_LENGTH = 4_096;

/** Most distinct cell styles one sheet may declare. */
export const MAX_SHEET_STYLES = 256;
/** Excel's own ceilings: a number-format code, and a column width in characters. */
const MAX_NUMBER_FORMAT = 255;
const MAX_COLUMN_WIDTH = 255;

/**
 * Presentation, per sheet, in the vocabulary the reader reports back
 * (packages/documents/src/sheet/model.ts): `styles` is the sheet's own style
 * table of Excel number-format codes and bold; `cellStyles` is a grid of
 * indexes into it, the same shape as `rows`; widths are in character units.
 * A `null` style entry means "no style", exactly like a missing entry past a
 * short row's end — the same way `null` is an empty cell in `rows` and an
 * unset width in `columnWidths`. Cross-field checks (an index or pane past the real cells) run in `execute`.
 */
const cellStyleSchema = z
  .object({
    numberFormat: z.string().min(1).max(MAX_NUMBER_FORMAT).optional(),
    bold: z.boolean().optional(),
  })
  .strict();
const presentationShape = {
  styles: z.array(cellStyleSchema).max(MAX_SHEET_STYLES).optional(),
  cellStyles: z
    .array(
      z
        .array(
          z
            .number()
            .int()
            .min(0)
            .max(MAX_SHEET_STYLES - 1)
            .nullable()
        )
        .max(MAX_SHEET_COLUMNS)
    )
    .max(MAX_SHEET_ROWS)
    .optional(),
  columnWidths: z
    .array(z.number().finite().min(0).max(MAX_COLUMN_WIDTH).nullable())
    .max(MAX_SHEET_COLUMNS)
    .optional(),
  frozen: z
    .object({
      rows: z.number().int().min(0).max(MAX_SHEET_ROWS),
      columns: z.number().int().min(0).max(MAX_SHEET_COLUMNS),
    })
    .strict()
    .optional(),
};

/**
 * One cell the model emits. The JSON type IS the cell type — a number stays a
 * number, a string stays a string, so `"007"` is text and `7` is a number and
 * nothing is inferred from the shape of the text. `null` is an empty cell. A
 * formula is `{ formula: "SUM(B2:B6)" }` WITHOUT its leading `=`.
 */
const cellSchema = z.union([
  z.string().max(MAX_CELL_TEXT, 'A cell holds more text than a spreadsheet cell allows.'),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.object({ formula: z.string().min(1).max(MAX_FORMULA_LENGTH) }).strict(),
]);
const rowsSchema = z
  .array(z.array(cellSchema).max(MAX_SHEET_COLUMNS, 'A row has too many columns.'))
  .min(1, 'Give at least one row of cells.')
  .max(MAX_SHEET_ROWS, 'The spreadsheet has too many rows.');

/**
 * ONE call carries either the single-sheet form (`rows`, optional `sheetName`
 * and that sheet's presentation beside it) or the multi-sheet form (`sheets`,
 * each with its own presentation). The single form keeps "make me a
 * spreadsheet" free of ceremony; the multi form makes a round trip expressible.
 *
 * THE EXCLUSIVITY AND LAYOUT CHECKS ARE ENFORCED IN `execute`, NOT HERE, and
 * that is a hard constraint: a `.refine()` turns the root into a `ZodEffects`,
 * and a gated tool whose `inputSchema` is not a plain `ZodObject` breaks this
 * runtime's tool-set construction (the live W3 permission-gate vertical timed
 * out after its first approval, naming no cause). `tool-schema-shape.test.ts`
 * pins it. The model gets an authored sentence instead of an opaque failure.
 */
export const writeSheetInputSchema = z
  .object({
    path: z.string().min(1).max(MAX_PATH_LENGTH),
    sheetName: z.string().min(1).max(MAX_SHEET_NAME).optional(),
    rows: rowsSchema.optional(),
    ...presentationShape,
    date1904: z.boolean().optional(),
    sheets: z
      .array(
        z
          .object({
            name: z.string().min(1).max(MAX_SHEET_NAME).optional(),
            rows: rowsSchema,
            ...presentationShape,
          })
          .strict()
      )
      .min(1)
      .max(MAX_SHEET_TABS)
      .optional(),
  })
  .strict();

export type WriteSheetInput = z.infer<typeof writeSheetInputSchema>;

/** Both input forms build the SAME multi-sheet workbook, so there is one write path. */
export function sheetWorkbook(input: WriteSheetInput): SpreadsheetWorkbook {
  const { path: _path, sheetName, rows, sheets, date1904, ...presentation } = input;
  return {
    sheets: sheets ?? [
      {
        rows: rows ?? [],
        ...presentation,
        ...(sheetName === undefined ? {} : { name: sheetName }),
      },
    ],
    ...(date1904 === undefined ? {} : { date1904 }),
  };
}

/**
 * Partial style grids are allowed; any supplied style index must name a real
 * cell and a real style. A `null` entry supplies nothing, so like a missing one
 * it may sit past a short row's end.
 */
export function hasValidSheetLayout(sheet: SpreadsheetSheet): boolean {
  const width = sheet.rows.reduce((maximum, row) => Math.max(maximum, row.length), 0);
  if ((sheet.columnWidths?.length ?? 0) > width) return false;
  if (sheet.frozen && (sheet.frozen.rows > sheet.rows.length || sheet.frozen.columns > width))
    return false;
  return (sheet.cellStyles ?? []).every((row, rowIndex) =>
    row.every(
      (index, columnIndex) =>
        index === null ||
        (columnIndex < (sheet.rows[rowIndex]?.length ?? 0) &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < (sheet.styles?.length ?? 0))
    )
  );
}

/** Top-level presentation belongs to the single-sheet form; with `sheets` it goes inside each sheet. */
export function hasMisplacedSheetLayout(input: WriteSheetInput): boolean {
  return (
    input.sheets !== undefined &&
    (input.sheetName !== undefined ||
      input.styles !== undefined ||
      input.cellStyles !== undefined ||
      input.columnWidths !== undefined ||
      input.frozen !== undefined)
  );
}
