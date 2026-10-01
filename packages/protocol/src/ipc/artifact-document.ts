import { z } from 'zod';
import { nonnegativeSafeIntegerSchema } from '../entities/common.js';
import { folderRelativePathSchema } from '../entities/folder-artifact.js';
import { publicResponseSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';

/**
 * The wire shape of a PARSED document, and the escape hatch that covers every
 * document we cannot parse.
 *
 * WHY A PARSED PROJECTION RATHER THAN BYTES. `footprints.readArtifact` already
 * carries file bytes for text and images, and that is safe because the renderer
 * does nothing with them but decode UTF-8 or build a `data:` URL. A `.xlsx`,
 * `.docx` or `.pdf` is different in kind: rendering one means PARSING it, and
 * the parse is the untrusted-input boundary (plan §7 W6 acceptance 6). Handing
 * those bytes to the renderer would put a hostile-file parser inside the window
 * that draws the user's whole product — a parser crash would take the UI with
 * it, and a parser bug would be reachable from a document someone emailed.
 *
 * So the bytes stop in main, behind the bounded parsers in
 * `@worksmith/documents`, and what crosses is this: a small, closed, entirely
 * data-shaped projection with no strings the renderer executes and no fields
 * the renderer re-parses. It is the same discipline the attachment path uses
 * for host paths (D-38g) applied to a different asset — the privileged side
 * holds the dangerous thing and hands over a bounded derivative.
 *
 * THE BOUNDS HERE ARE WIRE BOUNDS, not parse bounds. The parser's own ceilings
 * (`DOCUMENT_LIMITS`) decide what may be read at all; these decide what may be
 * SENT, so a legitimately enormous workbook becomes a truncated preview with
 * `truncated: true` on it rather than a response that blows the 512 KiB public
 * response cap and turns into an opaque boundary error.
 */

/** The grid a preview may carry: enough to read, bounded to fit one response. */
export const ARTIFACT_SHEET_MAX_ROWS = 1_000;
export const ARTIFACT_SHEET_MAX_COLUMNS = 64;
export const ARTIFACT_SHEET_MAX_SHEETS = 32;
/** Total cells across all previewed sheets, the bound that actually binds. */
export const ARTIFACT_SHEET_MAX_CELLS = 20_000;
/** Longest text one cell may carry before it is elided. */
export const ARTIFACT_CELL_MAX_CHARS = 512;
/** Most formula entries one sheet reports. A sheet is readable without more. */
export const ARTIFACT_SHEET_MAX_FORMULAS = 4_096;
/** Most distinct cell styles one sheet carries; cells past it paint unstyled. */
export const ARTIFACT_SHEET_MAX_STYLES = 256;
/** Longest number-format code carried — Excel's own limit. */
export const ARTIFACT_NUMBER_FORMAT_MAX_CHARS = 255;
/** Widest column, in Excel character units — Excel's own limit. */
export const ARTIFACT_COLUMN_MAX_WIDTH = 255;
/** Prose bounds: blocks in the structure, characters in the flat projection. */
export const ARTIFACT_PROSE_MAX_BLOCKS = 4_000;
export const ARTIFACT_PROSE_MAX_CHARS = 200_000;
export const ARTIFACT_PROSE_MAX_BLOCK_CHARS = 8_000;
export const ARTIFACT_PROSE_MAX_TABLE_ROWS = 200;
export const ARTIFACT_PROSE_MAX_TABLE_COLUMNS = 32;

/**
 * How large a file the DOCUMENT arm will open — 16 MiB, sixty-four times the
 * 256 KiB the byte arm allows.
 *
 * The two ceilings differ because the two arms carry different things. A text
 * preview's bytes travel to the renderer, so its ceiling is a TRANSPORT bound.
 * A document's bytes never leave main; only the bounded projection above
 * travels. So the document ceiling is a PARSE bound instead, and it sits where
 * a person's real documents do — a 40-page PDF or a year of expenses is a few
 * megabytes — rather than where a JSON response happens to fit.
 */
export const ARTIFACT_DOCUMENT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * One cell as the wire carries it.
 *
 * A formula cell is absent from this union on purpose: a READ grid holds the
 * cached VALUE, and the expression lives in the sheet's separate `formulas`
 * map. Folding them together would force the viewer to choose between showing
 * the number and showing the formula, and the formula bar exists to show both.
 */
export const artifactSheetCellSchema = z.union([
  z.string().max(ARTIFACT_CELL_MAX_CHARS),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type ArtifactSheetCell = z.infer<typeof artifactSheetCellSchema>;

/**
 * How a cell is PRESENTED: its number-format code and whether it is bold.
 *
 * The code travels, not a pre-formatted string, because the renderer needs the
 * raw value too — the grid shows `25%` while the formula bar shows `0.25`, the
 * way a spreadsheet does. Formatting a number is pure arithmetic on data the
 * renderer already holds; nothing here is executed or re-parsed as markup.
 */
export const artifactCellStyleSchema = z
  .object({
    /** An Excel number-format code (`#,##0.00`, `0%`, `d-mmm-yy`). Absent = General. */
    numberFormat: z.string().min(1).max(ARTIFACT_NUMBER_FORMAT_MAX_CHARS).optional(),
    bold: z.literal(true).optional(),
  })
  .strict();
export type ArtifactCellStyle = z.infer<typeof artifactCellStyleSchema>;

export const artifactWorkbookSheetSchema = z
  .object({
    name: z.string().min(1).max(255),
    rows: z
      .array(z.array(artifactSheetCellSchema).max(ARTIFACT_SHEET_MAX_COLUMNS))
      .max(ARTIFACT_SHEET_MAX_ROWS),
    /**
     * A1 reference → formula text, without its leading `=`. An array of pairs
     * rather than a record because a record's keys are unbounded in number and
     * a JSON object with twenty thousand keys is a different cost shape than an
     * array with a `.max()` on it.
     */
    formulas: z
      .array(z.tuple([z.string().min(1).max(16), z.string().min(1).max(ARTIFACT_CELL_MAX_CHARS)]))
      .max(ARTIFACT_SHEET_MAX_FORMULAS),
    /** What the FILE holds, which may exceed what `rows` carries. */
    totalRows: nonnegativeSafeIntegerSchema,
    totalColumns: nonnegativeSafeIntegerSchema,
    /** True when a ceiling cut this sheet short. Never inferred by the viewer. */
    truncated: z.boolean(),
    /**
     * PRESENTATION, all optional (L5-1u). A sheet without them paints exactly as
     * it always has. `styles` is this sheet's own compact table — index 0 is
     * the unstyled default — and `cellStyles` indexes it, one entry per cell of
     * `rows`, so a million-format workbook still sends at most a few hundred.
     */
    styles: z.array(artifactCellStyleSchema).max(ARTIFACT_SHEET_MAX_STYLES).optional(),
    cellStyles: z
      .array(
        z
          .array(
            z
              .number()
              .int()
              .min(0)
              .max(ARTIFACT_SHEET_MAX_STYLES - 1)
          )
          .max(ARTIFACT_SHEET_MAX_COLUMNS)
      )
      .max(ARTIFACT_SHEET_MAX_ROWS)
      .optional(),
    /** Each column's width in Excel character units; `null` = the default. */
    columnWidths: z
      .array(z.number().min(0).max(ARTIFACT_COLUMN_MAX_WIDTH).nullable())
      .max(ARTIFACT_SHEET_MAX_COLUMNS)
      .optional(),
    /** Rows frozen at the top and columns frozen at the left. */
    frozen: z
      .object({
        rows: z.number().int().min(0).max(ARTIFACT_SHEET_MAX_ROWS),
        columns: z.number().int().min(0).max(ARTIFACT_SHEET_MAX_COLUMNS),
      })
      .strict()
      .optional(),
  })
  .strict();
/**
 * Named `…WorkbookSheet` rather than `…Sheet` on purpose: the renderer already
 * has an `ArtifactSheet` — the delimited CSV/TSV grid — and two types with one
 * name in the same import graph is how a viewer ends up rendering the wrong one.
 */
export type ArtifactWorkbookSheet = z.infer<typeof artifactWorkbookSheetSchema>;

/** The prose vocabulary, mirroring `@worksmith/documents`' `DocBlock`. */
export const artifactProseBlockSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('heading'),
      level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
      text: z.string().max(ARTIFACT_PROSE_MAX_BLOCK_CHARS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('paragraph'),
      text: z.string().max(ARTIFACT_PROSE_MAX_BLOCK_CHARS),
    })
    .strict(),
  z
    .object({ kind: z.literal('bullet'), text: z.string().max(ARTIFACT_PROSE_MAX_BLOCK_CHARS) })
    .strict(),
  z
    .object({ kind: z.literal('numbered'), text: z.string().max(ARTIFACT_PROSE_MAX_BLOCK_CHARS) })
    .strict(),
  z
    .object({
      kind: z.literal('table'),
      rows: z
        .array(
          z.array(z.string().max(ARTIFACT_CELL_MAX_CHARS)).max(ARTIFACT_PROSE_MAX_TABLE_COLUMNS)
        )
        .max(ARTIFACT_PROSE_MAX_TABLE_ROWS),
    })
    .strict(),
]);
export type ArtifactProseBlock = z.infer<typeof artifactProseBlockSchema>;

/**
 * How much of the source the reader could account for.
 *
 * `partial` is the honest answer for a PDF whose fonts we cannot decode or a
 * Word document built out of constructs this reader skips. Saying so is what
 * keeps the escape hatch on screen next to real content: the user can read what
 * we extracted AND open the original, instead of being told a partial read is
 * the whole document.
 */
export const artifactCoverageSchema = z.enum(['full', 'partial', 'none']);
export type ArtifactCoverage = z.infer<typeof artifactCoverageSchema>;

export const artifactDocumentSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('workbook'),
      sheets: z.array(artifactWorkbookSheetSchema).min(1).max(ARTIFACT_SHEET_MAX_SHEETS),
      /** True when sheets themselves were dropped, not just rows within one. */
      truncated: z.boolean(),
      /**
       * True when the workbook counts dates from 1904 (older Mac files). The
       * viewer needs it to turn a date serial into the right day.
       */
      date1904: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('prose'),
      format: z.enum(['docx', 'pdf']),
      blocks: z.array(artifactProseBlockSchema).max(ARTIFACT_PROSE_MAX_BLOCKS),
      text: z.string().max(ARTIFACT_PROSE_MAX_CHARS),
      truncated: z.boolean(),
      coverage: artifactCoverageSchema,
    })
    .strict(),
]);
export type ArtifactDocument = z.infer<typeof artifactDocumentSchema>;

/**
 * Why a parse produced nothing — the vocabulary `@worksmith/documents` refuses
 * with, carried through to the panel so the copy can name the actual problem
 * ("this file is password-protected") rather than a generic failure.
 */
export const artifactDocumentRefusalSchema = z.enum([
  'too_large',
  'too_complex',
  'decompression_bomb',
  'timeout',
  'encrypted',
  'truncated',
  'malformed',
  'unsupported_feature',
]);
export type ArtifactDocumentRefusal = z.infer<typeof artifactDocumentRefusalSchema>;

// ── The escape hatch ─────────────────────────────────────────────────────────

/**
 * What the panel may ask the OS to do with a file it cannot show.
 *
 * `reveal` selects the file in Finder. It never launches anything, so it is
 * offered for EVERY artifact — including the ones with no viewer and the ones
 * whose parse refused. That universality is the point: the plan's requirement
 * is that an unpreviewable format shows open-with/reveal, "never a bare
 * 'preview unavailable'" (plan §7 W6 acceptance 3).
 *
 * `open` hands the file to whatever application owns its type, which IS a
 * launch. It is therefore restricted to an extension allowlist of document and
 * media formats — see `artifactOpenWithAllowed` in the main-process handler.
 * A `.command`, a `.app` bundle or a shell script would otherwise be one click
 * from running, and "the agent wrote it and the user clicked the button" is not
 * a good enough answer for executing code.
 */
export const artifactOpenActionSchema = z.enum(['reveal', 'open']);
export type ArtifactOpenAction = z.infer<typeof artifactOpenActionSchema>;

/**
 * Why the OS was not asked. Same discipline as the read refusals: a refusal is
 * a SUCCESSFUL response carrying a reason, because the panel has to say why the
 * button did nothing.
 *
 * - `not_in_task` / `out_of_grant` / `not_found` mirror the read gates exactly,
 *   because the escape hatch runs the SAME three gates. A path the panel may
 *   not read is a path the panel may not reveal.
 * - `not_openable` — reveal is fine, but this extension is not on the launch
 *   allowlist. The panel keeps offering reveal.
 * - `refused_by_os` — the shell declined (no handler, or the OS said no).
 * - `changed_since` — reveal only: the file is a registered version whose bytes
 *   on disk no longer match it, so Finder would show something the agent did
 *   not make (L5-4, CL-162). The panel keeps offering Open.
 * - `folder_artifact` — reveal only: a C4 folder output (a site). Its retained
 *   snapshot is private app data and its root may be gone; it opens from its
 *   card instead.
 */
export const artifactOpenRefusalSchema = z.enum([
  'not_in_task',
  'out_of_grant',
  'not_found',
  'not_openable',
  'refused_by_os',
  'changed_since',
  'folder_artifact',
]);
export type ArtifactOpenRefusal = z.infer<typeof artifactOpenRefusalSchema>;

export const artifactOpenOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('done'), action: artifactOpenActionSchema }).strict(),
  z.object({ status: z.literal('refused'), reason: artifactOpenRefusalSchema }).strict(),
]);
export type ArtifactOpenOutcome = z.infer<typeof artifactOpenOutcomeSchema>;

/**
 * Extensions the panel may hand to the OS with `open`.
 *
 * An allowlist, never a denylist. A denylist of "dangerous" extensions is a
 * list of the ones somebody thought of, and macOS will happily execute a file
 * with no extension at all if its bits say so. Everything here is a document,
 * an image, or a media file whose default handler is a viewer.
 */
export const ARTIFACT_OPEN_WITH_EXTENSIONS: ReadonlySet<string> = new Set([
  'csv',
  'doc',
  'docx',
  'gif',
  'heic',
  'jpeg',
  'jpg',
  'key',
  'log',
  'md',
  'markdown',
  'mov',
  'mp3',
  'mp4',
  'numbers',
  'odp',
  'ods',
  'odt',
  'pages',
  'pdf',
  'png',
  'ppt',
  'pptx',
  'rtf',
  'tif',
  'tiff',
  'tsv',
  'txt',
  'wav',
  'webp',
  'xls',
  'xlsx',
]);

// ── The 409 edit commit ──────────────────────────────────────────────────────

/**
 * The largest edit the panel may commit — the same 256 KiB the byte preview
 * reads, deliberately.
 *
 * You may only edit a file you were shown WHOLE. A file past the preview
 * ceiling comes back as `too_large`, so the viewer never held all of it, so a
 * save would write back a truncation as if it were the document. Tying the two
 * numbers together is what makes that unrepresentable rather than merely
 * unlikely.
 */
export const ARTIFACT_EDIT_MAX_CHARS = 256 * 1024;

/**
 * What the viewer BELIEVED, sent back with the edit so the commit path can
 * check whether it is still true.
 *
 * Two independent witnesses travel, not one:
 *
 *  - `baseContentHash` is the identity of the BYTES the viewer was shown.
 *    `null` means "I believe there is no file here".
 *  - `baseUpdatedAt` is the durable footprint's own timestamp — the LEDGER's
 *    account of the file. It catches the case where a run rewrote the file to
 *    bytes that happen to hash the same, and, more usefully, it is the value
 *    the panel already watches to decide when to re-read.
 *
 * Both are revalidated at the commit, not at the open. A check performed when
 * the viewer loaded proves nothing about the moment the write lands, and the
 * window between them is exactly as long as the user spent typing.
 */
export const artifactEditRequestSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    target: z.string().min(1).max(4_096),
    baseContentHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    baseUpdatedAt: z.string().min(1).max(64),
    contents: z.string().max(ARTIFACT_EDIT_MAX_CHARS),
  })
  .strict();
export type ArtifactEditRequest = z.infer<typeof artifactEditRequestSchema>;

/**
 * Why an edit was not attempted at all, as distinct from a conflict.
 *
 * The first three mirror the read gates exactly — the edit path re-runs them
 * rather than trusting that the open already passed, because a grant can be
 * revoked while a viewer is open. `not_writable` is a grant that confers read
 * but not write: you may look at the file and you may not change it.
 */
export const artifactEditRefusalSchema = z.enum([
  'not_in_task',
  'out_of_grant',
  'not_writable',
  'not_a_file',
  'not_editable_kind',
  'too_large',
  'write_failed',
  'write_blocked',
]);
export type ArtifactEditRefusal = z.infer<typeof artifactEditRefusalSchema>;

/**
 * A CONFLICT names which witness disagreed, because the recovery differs.
 *
 * - `content_changed` — the bytes on disk are not the bytes the viewer had.
 * - `ledger_changed`  — a run touched this file since the viewer opened it.
 * - `path_changed`    — the path no longer canonicalizes where it did: it was
 *                       replaced by a symlink, or moved, or its parent was.
 *                       This one is a security answer as much as a concurrency
 *                       one, and it is the reason canonicalization is repeated
 *                       at the commit instead of cached from the open.
 *
 * The user's bytes are NEVER written on any of these, and the response carries
 * what is true now so the panel can offer a real recovery rather than "try
 * again" — which, unqualified, means "overwrite their work".
 */
export const artifactEditConflictSchema = z.enum([
  'content_changed',
  'ledger_changed',
  'path_changed',
]);
export type ArtifactEditConflict = z.infer<typeof artifactEditConflictSchema>;

export const artifactEditOutcomeSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('saved'),
      contentHash: z.string().regex(/^[0-9a-f]{64}$/),
      byteLength: nonnegativeSafeIntegerSchema,
      /** The ledger timestamp a subsequent edit should send as its base. */
      updatedAt: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      status: z.literal('conflict'),
      reason: artifactEditConflictSchema,
      /** What is on disk now, so the panel can offer a real comparison. */
      currentContentHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .nullable(),
      currentUpdatedAt: z.string().min(1).max(64).nullable(),
    })
    .strict(),
  z.object({ status: z.literal('refused'), reason: artifactEditRefusalSchema }).strict(),
]);
export type ArtifactEditOutcome = z.infer<typeof artifactEditOutcomeSchema>;

// ── The `/artifacts` ledger (Decision A4) ────────────────────────────────────

/** How many ledger rows one page carries. The page is not infinite scroll. */
export const ARTIFACT_LEDGER_PAGE_LIMIT = 500;

/**
 * One deliverable, as the ledger page reads it.
 *
 * Every field is DERIVED from `artifacts`/`artifact_versions` and the rows they
 * point at — this is the wire shape of the materialized projection, not a
 * second account of what happened. `versionCount` is the "edited 3 times" a
 * row can say without a second query, which is exactly the kind of thing the
 * old per-task footprint fan-out could not answer at all.
 */
export const artifactLedgerEntrySchema = z
  .object({
    artifactId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    /** Empty when the version's run has been deleted — never a guessed agent. */
    agentId: z.string().max(128),
    taskTitle: z.string().max(512),
    name: z.string().max(512),
    mimeType: z.string().max(255).nullable(),
    path: z.string().min(1).max(4_096),
    /**
     * `path` as a person may see it, when that differs: a home folder's path
     * from the home folder down (`~/Documents/leads.csv`). Absent when `path`
     * names no one's home. The Files card and the Artifacts page paint this;
     * `path` stays for reading and revealing the file (FOOTPRINT-HOVER-3).
     */
    pathDisplay: z.string().min(1).max(4_096).optional(),
    /**
     * The row's NAME beside `pathDisplay`: the last segment of the real path,
     * or `~` exactly when it IS a home folder (FOOTPRINT-HOVER-2 v1.2).
     */
    labelDisplay: z.string().min(1).max(4_096).optional(),
    sizeBytes: nonnegativeSafeIntegerSchema,
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    version: nonnegativeSafeIntegerSchema,
    versionCount: nonnegativeSafeIntegerSchema,
    kind: z.enum(['file', 'folder']).optional(),
    entry: folderRelativePathSchema.optional(),
    createdAt: z.string().min(1).max(64),
    updatedAt: z.string().min(1).max(64),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.kind === 'folder') !== (value.entry !== undefined))
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Folder entry requires folder kind',
      });
  });
export type ArtifactLedgerEntryWire = z.infer<typeof artifactLedgerEntrySchema>;

export const artifactLedgerPageSchema = z
  .object({
    entries: z.array(artifactLedgerEntrySchema).max(ARTIFACT_LEDGER_PAGE_LIMIT),
    /** True when the projection holds more rows than this page carries. */
    truncated: z.boolean(),
    /** The projection code version that built these rows — see A4. */
    projectionVersion: nonnegativeSafeIntegerSchema,
  })
  .strict();
export type ArtifactLedgerPage = z.infer<typeof artifactLedgerPageSchema>;

/** What a rebuild reports. Deliberately just the count — it is a maintenance op. */
export const artifactLedgerRebuildSchema = z
  .object({ rows: nonnegativeSafeIntegerSchema, projectionVersion: nonnegativeSafeIntegerSchema })
  .strict();
export type ArtifactLedgerRebuild = z.infer<typeof artifactLedgerRebuildSchema>;

// ── The channels these shapes travel on ──────────────────────────────────────

/**
 * `footprints.openArtifact`'s request.
 *
 * Declared here rather than inline in the channel map for the same reason the
 * transcript surface is: the root map is already the largest file in the
 * package, and a wave that adds four channels to it by writing them out
 * long-hand makes the next wave's addition the one that has to split it.
 */
export const artifactOpenRequestSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    target: z.string().min(1).max(4_096),
    action: artifactOpenActionSchema,
  })
  .strict();

/**
 * L5-2: a site version's private preview address. The version is the newest
 * one when omitted. Main answers `http://<token>.localhost:<port>/` (one origin per
 * site), the same
 * address "Open in browser" uses, valid while the app runs.
 */
export const artifactPreviewSiteRequestSchema = z
  .object({
    artifactId: z.string().min(1).max(RUNTIME_LIMITS.idCharacters),
    version: z.number().int().positive().optional(),
  })
  .strict();
export const artifactPreviewSiteSchema = z
  .object({
    url: z
      .string()
      .max(256)
      .regex(/^http:\/\/[0-9a-f]{48}\.localhost:\d{1,5}\/$/u),
  })
  .strict();
export type ArtifactPreviewSiteRequest = z.infer<typeof artifactPreviewSiteRequestSchema>;

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);
const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

/**
 * The W6 artifact channels.
 *
 * `open` and `write` sit HERE rather than beside `footprints.readArtifact`
 * because they are operations on the artifact, not on the ledger that happens
 * to authorize them — and because the root channel map is already the largest
 * file in this package, so a wave that adds four channels to it long-hand makes
 * the next wave's addition the one that has to split it. Authorization is
 * unaffected: both run exactly the three gates the read runs.
 */
export const artifactChannels = {
  /**
   * The `/artifacts` ledger page. ONE read over the materialized projection
   * (Decision A4), replacing the renderer's per-task footprint fan-out — up to
   * fifty round trips to answer a question one indexed table already answers.
   */
  listLedger: defineChannel({
    request: requestCap(
      z
        .object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(ARTIFACT_LEDGER_PAGE_LIMIT)
            .default(ARTIFACT_LEDGER_PAGE_LIMIT),
        })
        .strict(),
      'Artifact-ledger request'
    ),
    response: responseCap(artifactLedgerPageSchema, 'Artifact-ledger response'),
  }),
  /**
   * THE REBUILD COMMAND A4 asks for. Exposed rather than hidden: a derived
   * table whose only repair path is "delete the workspace" is a table the user
   * cannot recover from — and because the rebuild is proven byte-identical,
   * running it is never destructive.
   */
  rebuildLedger: defineChannel({
    request: requestCap(z.object({}).strict(), 'Artifact-ledger rebuild request'),
    response: responseCap(artifactLedgerRebuildSchema, 'Artifact-ledger rebuild response'),
  }),
  /** The escape hatch — see `main/artifact-escape-hatch.ts` for the gates. */
  open: defineChannel({
    request: requestCap(artifactOpenRequestSchema, 'Artifact-open request'),
    response: publicResponseSchema(artifactOpenOutcomeSchema),
  }),
  /** L5-2's site preview — see `main/site-preview/site-preview-server.ts`. */
  previewSite: defineChannel({
    request: requestCap(artifactPreviewSiteRequestSchema, 'Site-preview request'),
    response: publicResponseSchema(artifactPreviewSiteSchema),
  }),
  /** The 409 edit commit — see `agent/documents/document-edit.ts`. */
  write: defineChannel({
    request: requestCap(artifactEditRequestSchema, 'Artifact-edit request'),
    response: publicResponseSchema(artifactEditOutcomeSchema),
  }),
} as const;

/** Keep the large root map's declaration named instead of re-emitting inline. */
export function withArtifactChannels<Base extends object>(
  base: Base
): Base & { readonly artifacts: typeof artifactChannels } {
  return { ...base, artifacts: artifactChannels };
}
