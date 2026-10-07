import type { Result } from '../../shared/result.js';
import type {
  FileWorkspaceError,
  WriteFileOptions,
  WriteFileOutcome,
} from '../fs/file-workspace-port.js';

/**
 * The document boundary — TYPES ONLY (plan §3.2-9, "Documents as deterministic
 * operations").
 *
 * THE MODEL NEVER EMITS DOCUMENT BYTES. A `.xlsx` is a zip of XML parts and a
 * `.pdf` is an object graph with a byte-offset cross-reference table; a language
 * model asked for either produces something that looks right and does not open.
 * So the tools take STRUCTURE — a grid of cells, a list of blocks — and a port
 * turns that into a file. This is the same discipline `SpreadsheetAuthorPort`
 * established for `.xlsx`, generalised to the four operations W6 adds.
 *
 * WHY THE PORT AND NOT agent-core. Two reasons, and the second is the one that
 * matters: agent-core stays free of node:fs and of every vendor, so it can be
 * tested and reasoned about without a filesystem — and the parsers behind these
 * operations are an UNTRUSTED-INPUT BOUNDARY with ceilings, refusals and a
 * threat model of their own (`@worksmith/documents`). Keeping them behind a port
 * means the boundary has exactly one implementation and one place to audit,
 * rather than being re-entered from wherever a tool happens to be defined.
 *
 * WHY THE PORT WRITES rather than returning bytes: identical to the spreadsheet
 * author's reason. The bytes must land through the same per-path write lock and
 * the same temp→fsync→rename atomic replace a text write uses, so a document and
 * a text file written to one path still serialize against each other and both
 * honour drift detection.
 */

/** A cell as a READ returns it. A formula's TEXT rides in the sheet's map. */
export type DocumentCell = string | number | boolean | null;

/** One sheet a `sheet.read` returns. */
export interface DocumentSheet {
  readonly name: string;
  readonly rows: readonly (readonly DocumentCell[])[];
  /** A1 reference → formula text, without its leading `=`. */
  readonly formulas: readonly (readonly [string, string])[];
  readonly totalRows: number;
  readonly totalColumns: number;
  readonly truncated: boolean;
}

export interface DocumentWorkbookRead {
  /** Hash of the exact raw bytes parsed by this successful read. */
  readonly contentHash: string;
  readonly sheets: readonly DocumentSheet[];
  readonly truncated: boolean;
}

/** The prose vocabulary both document writers render and both readers produce. */
export type DocumentBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'bullet'; readonly text: string }
  | { readonly kind: 'numbered'; readonly text: string }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] };

export interface DocumentDraftInput {
  readonly title?: string;
  readonly blocks: readonly DocumentBlock[];
}

export interface DocumentProseRead {
  /** Hash of the exact raw bytes parsed by this successful read. */
  readonly contentHash: string;
  readonly blocks: readonly DocumentBlock[];
  readonly text: string;
  readonly truncated: boolean;
  /**
   * How much of the source the reader accounted for. `partial` is a real and
   * common answer — a PDF whose fonts resist decoding, a Word file built from
   * constructs the reader skips — and the tool surfaces it verbatim so the
   * model can say "there is more in this file" instead of treating a partial
   * extraction as the whole document.
   */
  readonly coverage: 'full' | 'partial' | 'none';
}

/**
 * What `createDocument` reports: the write, plus how many pages the written
 * `.docx` is estimated to print on (US Letter) — the check an agent makes
 * before it tells a person a document fits a length they asked for.
 */
export interface DocumentCreateOutcome extends WriteFileOutcome {
  readonly estimatedPages: number;
}

/**
 * What `createPdf` reports: the write, plus the exact number of pages the
 * written `.pdf` has (US Letter), from the same layout that drew them.
 */
export interface PdfCreateOutcome extends WriteFileOutcome {
  readonly pages: number;
}

/**
 * The four read/create operations, plus the sheet read.
 *
 * Every one takes an ALREADY-RESOLVED path: the tool checks the folder grant
 * before calling, exactly as the text tools do, so the port never re-implements
 * containment and can never disagree with the gate about it.
 */
export interface DocumentPort {
  /** `sheet.read` — values AND formula text, from a real `.xlsx`. */
  readSheet(path: string): Promise<Result<DocumentWorkbookRead, FileWorkspaceError>>;
  /** `doc.read` — a real `.docx` reduced to the block vocabulary. */
  readDocument(path: string): Promise<Result<DocumentProseRead, FileWorkspaceError>>;
  /** `pdf.read_text` — a real `.pdf`'s text, with its coverage stated. */
  readPdfText(path: string): Promise<Result<DocumentProseRead, FileWorkspaceError>>;
  /** `doc.create` — author a `.docx`, and estimate how many pages it prints on. */
  createDocument(
    path: string,
    draft: DocumentDraftInput,
    options?: WriteFileOptions
  ): Promise<Result<DocumentCreateOutcome, FileWorkspaceError>>;
  /** `pdf.create` — author a `.pdf`, and count the pages it has. */
  createPdf(
    path: string,
    draft: DocumentDraftInput,
    options?: WriteFileOptions
  ): Promise<Result<PdfCreateOutcome, FileWorkspaceError>>;
}
