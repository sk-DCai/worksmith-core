// The narrow boundary that turns a model-supplied grid of cells into an authored
// `.xlsx` file on disk. TYPES ONLY — agent-core stays electron/node:fs-free and
// carries no xlsx serializer; the desktop composition injects a concrete
// `SpreadsheetAuthorPort` (apps/desktop/src/agent/spreadsheet-author.ts) built on
// a pure-JS writer. See w3-design.md §D1 for the same discipline the file tools
// follow.
//
// WHY A GRID RATHER THAN BYTES. A language model cannot emit a valid `.xlsx` — it
// is a zip of XML parts, and a model asked for raw bytes produces neither valid
// zip framing nor stable XML. It CAN reliably emit a two-dimensional array of
// cell values, which is what a spreadsheet is to the person asking for one. So
// the tool takes structured cells and the port serializes them; the model never
// touches the binary format it cannot produce.
//
// WHY THE PORT WRITES, not just serializes. The bytes must land through the SAME
// rails a text write uses — the per-path write lock, the temp→fsync→rename atomic
// replace, and the drift precondition (F-56 / F-18). Handing agent-core the bytes
// to write itself would route a binary artifact around those rails; instead the
// port both builds the file and writes it, reusing the exact lock and atomic
// replacer the text path already holds, so a text write and a sheet write to one
// path still serialize against each other.

import type { Result } from '../../shared/result.js';
import type {
  FileWorkspaceError,
  WriteFileOptions,
  WriteFileOutcome,
} from './file-workspace-port.js';

/**
 * One cell as the model emits it: a bare scalar, an empty cell (`null`), or a
 * live formula. The formula case carries the expression WITHOUT its leading `=`
 * (`SUM(B2:B6)`), so the sheet re-computes it when opened rather than freezing a
 * value the model guessed. A number stays a number and a string stays a string:
 * the type is the JSON type, never inferred from the text, so `"007"` is text and
 * `7` is a number.
 */
export type SpreadsheetCell = string | number | boolean | null | { readonly formula: string };

/** One authored sheet: an optional tab name and its rows of cells. */
export interface SpreadsheetSheet {
  /** The tab name. Absent means the writer's default. */
  readonly name?: string;
  /** Row-major cells. A shorter row simply has fewer trailing cells. */
  readonly rows: readonly (readonly SpreadsheetCell[])[];
}

/** A workbook the port serializes to `.xlsx`. One sheet in v1. */
export interface SpreadsheetWorkbook {
  readonly sheet: SpreadsheetSheet;
}

/**
 * Serialize `workbook` to `.xlsx` and write those bytes to `path`, atomically and
 * under the same per-path write lock the text tools use.
 *
 * `path` MUST already be resolved within the run's folder grants — the tool
 * validates the grant before calling this, exactly as the text write does. The
 * precondition in `options` is evaluated INSIDE the write lock, so a binary
 * artifact honours drift detection the same way a text file does. A serializer
 * failure and a disk failure return DISTINCT authored refusals so the caller can
 * tell "the file could not be built" from "the file could not be saved".
 */
export interface SpreadsheetAuthorPort {
  writeXlsx(
    path: string,
    workbook: SpreadsheetWorkbook,
    options?: WriteFileOptions
  ): Promise<Result<WriteFileOutcome, FileWorkspaceError>>;
}
