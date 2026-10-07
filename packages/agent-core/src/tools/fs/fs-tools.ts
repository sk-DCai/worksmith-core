import type { ExecutionAbortOptions } from '../execution-control.js';
// The folder-grant-scoped filesystem tools: fs.read, fs.write, fs.edit, fs.list,
// fs.search.
// Defined as pure AI-SDK `tool()` factories (the repo pins ai@7). agent-core is
// electron/node:fs-free — every `execute` calls the injected FileWorkspacePort
// only, and the *permission decision* is NOT here: it happens at the
// ToolLifecyclePort.beforeExecute gate (w3-design.md §D1/§D3). Each tool
// declares a permissionKey, riskProfile, and a `summarize(input)` that authors
// the plain-language approval card, carried on the shared gate metadata Symbol
// (../tool-metadata.ts).

import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type {
  FileWorkspacePort,
  FolderGrantsSource,
  InGrantRefusal,
  WriteFileOptions,
} from './file-workspace-port.js';
import { FS_WRITE_DESCRIPTION, grantedFoldersNote } from './granted-folders.js';
import { readView } from './read-range.js';
import { createInMemoryFileReadReceipts, type FileReadReceipts } from './read-receipts.js';
import {
  findMatchingLines,
  type LineMatch,
  looksBinary,
  looksLikeARegex,
  matchesGlob,
} from './search-matching.js';
import type { SpreadsheetAuthorPort } from './spreadsheet-author-port.js';
import {
  type FsSearchSummaryInput,
  summarizeEdit,
  summarizeList,
  summarizeRead,
  summarizeSearch,
  summarizeWrite,
  summarizeWriteSheet,
} from './summaries.js';
import {
  hasMisplacedSheetLayout,
  hasValidSheetLayout,
  MAX_SHEET_CELLS,
  sheetWorkbook,
  type WriteSheetInput,
  writeSheetInputSchema,
} from './write-sheet-schema.js';

export type { FsPermissionKey } from './permission-keys.js';
export {
  MAX_CELL_TEXT,
  MAX_FORMULA_LENGTH,
  MAX_SHEET_CELLS,
  MAX_SHEET_COLUMNS,
  MAX_SHEET_NAME,
  MAX_SHEET_ROWS,
  MAX_SHEET_TABS,
} from './write-sheet-schema.js';

const MAX_PATH_LENGTH = 4_096;
const MAX_CONTENTS_BYTES = 1_000_000;
const POSIX_SEP = '/';

/** The one extension this tool may write — see the honesty note on the tool. */
const XLSX_EXTENSION = '.xlsx';

/**
 * How many entries one `fs.list` call may return.
 *
 * A folder is not a file: nothing bounds how many things are in it, and a
 * `node_modules` or a Downloads directory would spend a large share of the
 * model's context on names it will never open. Every real project folder fits
 * well under this; the ones that do not are folders the model should narrow
 * rather than read out. Whatever the cap cuts is DISCLOSED — the result carries
 * the folder's true entry count and a notice — because a listing that looks
 * complete but is not would have the model conclude a file is absent when it
 * was only cut off (the silent-truncation shape of F-04).
 */
export const MAX_LIST_ENTRIES = 250;

/*
 * The six bounds on one `fs.search` call. Search is the only fs tool whose cost
 * is not named by its arguments — `fs.read` costs one file, but a search costs
 * whatever is under the folder — so every dimension that can run away has a cap,
 * and each of these prevents a different runaway. Everything a cap cuts is
 * DISCLOSED: a search that looks exhaustive but is not would have the model
 * conclude the text is absent when it merely stopped looking (F-04's shape).
 *
 * There is deliberately NO skip-list of noisy folders (`node_modules`, `.git`).
 * Hiding files from a search is the same defect as truncating one silently, and
 * the entry cap plus a disclosed notice is the honest version of the same
 * protection.
 */

/** Directory entries one walk may visit — bounds a very WIDE tree. */
export const MAX_SEARCH_ENTRIES = 20_000;
/** Directory levels one walk may descend — bounds a very DEEP tree. */
export const MAX_SEARCH_DEPTH = 12;
/**
 * Files whose contents one search may open. The walk is cheap and the reads are
 * not, so this — not the entry cap — is what bounds a query that matches
 * nothing across a large tree.
 */
export const MAX_SEARCH_FILES_READ = 400;
/**
 * Largest file a search will open, checked against the size the WALK already
 * carries so an oversized file costs nothing at all. Matched to the tools' write
 * ceiling: search will not read a file larger than the fs tools would write.
 */
export const MAX_SEARCH_FILE_BYTES = MAX_CONTENTS_BYTES;
/** Files reported with matches. */
export const MAX_SEARCH_RESULT_FILES = 50;
/** Matching lines reported per file — a file with 900 hits needs narrowing, not printing. */
export const MAX_MATCHES_PER_FILE = 5;
/** A minified bundle is one line of a million characters; an excerpt is not. */
const MAX_MATCH_LINE_CHARS = 240;
const MAX_SEARCH_TEXT_LENGTH = 1_000;
const MAX_NAME_PATTERN_LENGTH = 256;

const pathSchema = z.string().min(1).max(MAX_PATH_LENGTH);
const contentsSchema = z.string().max(MAX_CONTENTS_BYTES, 'File contents exceed the maximum size.');

/** 1-based, inclusive line bounds for a range read (L2-4). */
const lineSchema = z.number().int().min(1).optional();
const readInputSchema = z
  .object({ path: pathSchema, startLine: lineSchema, endLine: lineSchema })
  .strict();
const writeInputSchema = z.object({ path: pathSchema, contents: contentsSchema }).strict();
const editInputSchema = z.object({ path: pathSchema, contents: contentsSchema }).strict();
// `path` and nothing else, deliberately: the gate's target extraction, the
// disk probe and the folder-grant preflight all read `input.path`, so an fs
// tool that named its target anything else would slip past all three.
const listInputSchema = z.object({ path: pathSchema }).strict();
/**
 * `path` is the search ROOT and keeps its name for the same reason the other
 * four do — the gate's target extraction, the disk probe and the folder-grant
 * preflight all read `input.path`.
 *
 * Both filters are optional in the SCHEMA and one is required by the tool: a
 * `.refine()` would fail the call before `execute` runs, and the model would
 * get a schema error where an authored sentence telling it what to add is worth
 * far more (F-03's lesson about causeless failures).
 *
 * `containsText`, not `contentPattern`: the name has to teach that the text is
 * matched literally, because a model that believes it has a regex sends
 * `\bfoo\b`, gets nothing, and concludes the text is absent.
 */
const searchInputSchema = z
  .object({
    path: pathSchema,
    containsText: z.string().min(1).max(MAX_SEARCH_TEXT_LENGTH).optional(),
    namePattern: z.string().min(1).max(MAX_NAME_PATTERN_LENGTH).optional(),
    caseSensitive: z.boolean().optional(),
  })
  .strict();

type ReadInput = z.infer<typeof readInputSchema>;
type WriteInput = z.infer<typeof writeInputSchema>;
type EditInput = z.infer<typeof editInputSchema>;
type ListInput = z.infer<typeof listInputSchema>;
type SearchInput = z.infer<typeof searchInputSchema>;

/** True when a path names an `.xlsx` file (case-insensitive). */
export function hasXlsxExtension(path: string): boolean {
  return path.toLowerCase().endsWith(XLSX_EXTENSION);
}

const OUT_OF_GRANT = {
  ok: false as const,
  error: createSafeToolError('out_of_grant'),
};

/** TOOL-ERRORS-3: inside a grant, a file stands where the path needs a folder. */
const notAFolder = (refusal: InGrantRefusal) => ({
  ok: false as const,
  error: createSafeToolError('not_a_folder'),
  fileInTheWay: refusal.fileInTheWay,
});

/** Line-based diffstat via an LCS: how many lines were added vs removed. */
export function computeLineDiffstat(
  before: string,
  after: string
): { readonly added: number; readonly removed: number } {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const lcs = longestCommonSubsequenceLength(oldLines, newLines);
  return { added: newLines.length - lcs, removed: oldLines.length - lcs };
}

function splitLines(text: string): readonly string[] {
  if (text === '') return [];
  const withoutTrailing = text.endsWith('\n') ? text.slice(0, -1) : text;
  return withoutTrailing.split('\n');
}

function longestCommonSubsequenceLength(a: readonly string[], b: readonly string[]): number {
  const rows = a.length;
  const cols = b.length;
  // Rolling two-row DP keeps memory at O(cols) for large files.
  let previous = new Array<number>(cols + 1).fill(0);
  for (let i = 1; i <= rows; i += 1) {
    const current = new Array<number>(cols + 1).fill(0);
    for (let j = 1; j <= cols; j += 1) {
      current[j] =
        a[i - 1] === b[j - 1]
          ? (previous[j - 1] ?? 0) + 1
          : Math.max(previous[j] ?? 0, current[j - 1] ?? 0);
    }
    previous = current;
  }
  return previous[cols] ?? 0;
}

/**
 * Runtime-only context threaded into {@link buildFsTools}. The folder grants are
 * set by trusted admission (model-never-sets); the port is the desktop-injected
 * filesystem boundary. `homeDir` shortens user-friendly paths in summaries.
 *
 * It lives HERE, beside the builder it is threaded into, rather than in
 * `file-workspace-port.ts`. That is what every other tool slice does
 * (`ShellToolContext`, `FetchToolContext`, `CapabilityToolContext`), and it is
 * also what keeps the port modules acyclic: this type names BOTH ports, so
 * holding it in one of them made that port depend on its sibling while the
 * sibling already depended back on it.
 */
export interface FsToolContext {
  readonly port: FileWorkspacePort;
  readonly grants: FolderGrantsSource;
  /** Absolute home directory used to shorten paths to `~/…` in summaries. */
  readonly homeDir?: string;
  /**
   * Where this tool set records what it has seen on disk, so a later write can
   * refuse to overwrite bytes that moved (F-18).
   *
   * INJECT IT. The default is a private store with the tool set's own lifetime,
   * and the tool set is rebuilt every turn — while the model now carries file
   * contents across turns in its history, which is exactly the staleness the
   * guard exists to catch. A store held by the composition gives the guard a
   * run-shaped lifetime instead of a turn-shaped one.
   */
  readonly readReceipts?: FileReadReceipts;
  /**
   * The binary-spreadsheet authoring boundary. Present only when the composition
   * injects it: like the capability tools, `fs.write_sheet` is built into the
   * model's tool set ONLY when a real backend exists, so a run with no author
   * port never sees a tool it cannot use. Production always injects it.
   */
  readonly spreadsheetAuthor?: SpreadsheetAuthorPort;
}

/**
 * Build the fs ToolSet bound to a run's context. The returned tools use AI-SDK
 * `tool()` so they slot into the existing ToolSet chain; the fs metadata rides
 * on a non-enumerable Symbol read by the gating layer.
 */
export function buildFsTools(ctx: FsToolContext): ToolSet {
  // Grants may be a LIVE source: a folder revoked mid-run must stop the very
  // next call, so nothing here may snapshot the list (E2E finding F-13).
  const grantsNow = (): readonly FolderGrant[] =>
    typeof ctx.grants === 'function' ? ctx.grants() : ctx.grants;

  // A private store when the composition supplied none. Turn-shaped rather than
  // run-shaped, which is weaker — see `FsToolContext.readReceipts`.
  const receipts = ctx.readReceipts ?? createInMemoryFileReadReceipts();

  // The canonical target, or the refusal the model gets. One read of the live
  // grants serves both, so a refusal is explained against the grants that made
  // it; only a file in the way inside a grant is told apart from out_of_grant.
  const resolveTarget = async (path: string) => {
    const grants = grantsNow();
    const resolved = await ctx.port.resolveWithinGrant(path, grants);
    if (resolved !== null) return resolved;
    const why = (await ctx.port.explainRefusal?.(path, grants)) ?? null;
    return why === null ? OUT_OF_GRANT : notAFolder(why);
  };

  // The folders the turn context may name: exactly those `fs.list` would open
  // right now, asked the way it asks (OUTPUTS-GRANT-1). The shared
  // `resolveWithinGrant` is the authority: a grant that is moved or reached
  // through a link resolves to nothing. Authority is not existence, though:
  // the resolver also accepts a folder not made yet under a parent grant, as
  // the run's outputs folder is under the workspace root before its first
  // spill, so the port's own `listDirectory` must open it too (CL-989 F2). A
  // limit of 0 reads no entries.
  const offeredGrants = async (): Promise<readonly FolderGrant[]> => {
    const grants = grantsNow();
    const opens = async (grant: FolderGrant): Promise<boolean> => {
      const resolved = await ctx.port.resolveWithinGrant(grant.path, grants);
      return resolved !== null && (await ctx.port.listDirectory(resolved, 0)).ok;
    };
    const usable = await Promise.all(grants.map(opens));
    return grants.filter((_, index) => usable[index]);
  };

  /**
   * The precondition to attach to a write, built from what THIS run last saw.
   *
   * A path never observed yields no precondition at all: the write proceeds
   * exactly as it did before the guard existed. That is deliberate — the model
   * may legitimately be told a file's contents by the user, and refusing every
   * unread write would break the first save of every file.
   */
  const preconditionFor = (resolved: string, control: ExecutionAbortOptions): WriteFileOptions => {
    const expected = receipts.expected(resolved);
    return {
      ...(control.abortSignal ? { abortSignal: control.abortSignal } : {}),
      ...(expected === undefined ? {} : { precondition: { expectedContentHash: expected } }),
    };
  };

  // The spreadsheet author, when the composition wired one. Its presence is what
  // decides whether `fs.write_sheet` is built at all — see the return below.
  const spreadsheetAuthor = ctx.spreadsheetAuthor;

  const readTool = tool({
    description:
      'Read the contents of a file the agent has been granted access to. Provide an absolute path. A large file comes back as an excerpt that says which lines it left out; pass startLine and endLine (1-based, inclusive) to read any part of it, including a saved tool output.',
    inputSchema: readInputSchema,
    async execute(input: ReadInput) {
      const resolved = await resolveTarget(input.path);
      if (typeof resolved !== 'string') return resolved;
      const result = await ctx.port.readSnapshot(resolved);
      if (!result.ok) {
        // A read that found nothing is still an OBSERVATION, and the one that
        // lets a later create refuse a file that appeared in the meantime.
        // Any other failure taught us nothing, so it must not leave a receipt.
        if (result.error.code === 'not_found') receipts.observed(resolved, null);
        return { ok: false as const, error: result.error };
      }
      receipts.observed(resolved, result.value.contentHash);
      return { ok: true as const, path: input.path, ...readView(result.value.contents, input) };
    },
  });

  const writeTool = tool({
    description: FS_WRITE_DESCRIPTION,
    inputSchema: writeInputSchema,
    async execute(input: WriteInput, control: ExecutionAbortOptions = {}) {
      const resolved = await resolveTarget(input.path);
      if (typeof resolved !== 'string') return resolved;
      const result = await ctx.port.writeFile(
        resolved,
        input.contents,
        preconditionFor(resolved, control)
      );
      // A REFUSED write observed nothing, so the receipt must stand: the retry
      // has to be measured against the bytes we really saw, not against contents
      // that never reached disk.
      if (!result.ok) return { ok: false as const, error: result.error };
      receipts.observed(resolved, result.value.contentHash);
      return {
        ok: true as const,
        path: input.path,
        created: result.value.created,
        bytesWritten: result.value.bytesWritten,
      };
    },
  });

  const editTool = tool({
    description:
      'Change the contents of an existing file inside a granted folder. Provide an absolute path and the full replacement contents.',
    inputSchema: editInputSchema,
    async execute(input: EditInput, control: ExecutionAbortOptions = {}) {
      const resolved = await resolveTarget(input.path);
      if (typeof resolved !== 'string') return resolved;
      // No pre-read. It used to happen here purely to feed the diffstat, and it
      // was worse than useless for the drift guard: a read taken a microsecond
      // before the write always agrees with itself, so it would have made every
      // precondition pass. The port returns what it actually replaced, read
      // under the same lock that replaced it, so one call now does both jobs.
      const result = await ctx.port.writeFile(
        resolved,
        input.contents,
        preconditionFor(resolved, control)
      );
      if (!result.ok) return { ok: false as const, error: result.error };
      receipts.observed(resolved, result.value.contentHash);
      const diffstat = computeLineDiffstat(result.value.previousContents ?? '', input.contents);
      return {
        ok: true as const,
        path: input.path,
        created: result.value.created,
        diffstat,
      };
    },
  });

  const listTool = tool({
    description:
      'List the files and folders directly inside a folder the agent has been granted access to. One level only — it does not look inside subfolders. Provide an absolute path.',
    inputSchema: listInputSchema,
    async execute(input: ListInput) {
      const resolved = await resolveTarget(input.path);
      if (typeof resolved !== 'string') return resolved;
      const result = await ctx.port.listDirectory(resolved, MAX_LIST_ENTRIES);
      if (!result.ok) return { ok: false as const, error: result.error };
      const { entries, totalEntries } = result.value;
      const truncated = totalEntries > entries.length;
      return {
        ok: true as const,
        path: input.path,
        entries,
        totalEntries,
        truncated,
        // Said twice on purpose: the flag and the true count for anything
        // reading the shape, a sentence for the model reading the prose.
        ...(truncated
          ? {
              notice: `Showing the first ${entries.length} of ${totalEntries} entries, sorted by name. Narrow the path to reach the rest.`,
            }
          : {}),
      };
    },
  });

  const searchTool = tool({
    description:
      'Find files inside a folder the agent has been granted access to, searching all subfolders. Give `containsText` to find files holding a piece of text (matched exactly, NOT as a regular expression or wildcard), `namePattern` to match file names as a glob (`*.md`, `src/**/*.ts`), or both to search only the files whose names match. Provide an absolute path.',
    inputSchema: searchInputSchema,
    async execute(input: SearchInput) {
      // Checked before the grant on purpose: it reads no disk, discloses
      // nothing, and saves an out-of-grant probe on a call that cannot work.
      if (input.containsText === undefined && input.namePattern === undefined) {
        return { ok: false as const, error: createSafeToolError('search_needs_a_pattern') };
      }
      const resolved = await resolveTarget(input.path);
      if (typeof resolved !== 'string') return resolved;
      const walk = await ctx.port.walkFiles(resolved, {
        maxEntries: MAX_SEARCH_ENTRIES,
        maxDepth: MAX_SEARCH_DEPTH,
      });
      if (!walk.ok) return { ok: false as const, error: walk.error };

      const rootPrefix = resolved.endsWith(POSIX_SEP) ? resolved : `${resolved}${POSIX_SEP}`;
      const caseSensitive = input.caseSensitive ?? true;
      const named =
        input.namePattern === undefined
          ? walk.value.files
          : walk.value.files.filter((file) =>
              matchesGlob(input.namePattern ?? '', relativeTo(rootPrefix, file.path))
            );

      const files: SearchResultFile[] = [];
      let totalFiles = 0;
      let skippedBinaryFiles = 0;
      let skippedLargeFiles = 0;
      let mostMatchesInOneFile = 0;
      let anyFileTruncated = false;
      let filesOpened = 0;
      let readCapHit = false;

      for (const candidate of named) {
        // The walk is careful, but it is not the boundary. Every path a match
        // could be reported from goes back through `resolveWithinGrant` against
        // the LIVE grants before it is opened, so a stray path — a bug, a race,
        // a link realized after the walk saw it — can cost a name but never a
        // byte, and a folder revoked mid-search stops the rest of it.
        if ((await ctx.port.resolveWithinGrant(candidate.path, grantsNow())) === null) continue;

        if (input.containsText === undefined) {
          totalFiles += 1;
          if (files.length < MAX_SEARCH_RESULT_FILES) {
            files.push({
              path: candidate.path,
              sizeBytes: candidate.sizeBytes,
              matches: [],
              totalMatches: 0,
              truncated: false,
            });
          }
          continue;
        }

        // The size gate reads the walk's own stat, so an oversized file is
        // refused without ever being opened.
        if (candidate.sizeBytes > MAX_SEARCH_FILE_BYTES) {
          skippedLargeFiles += 1;
          continue;
        }
        if (filesOpened >= MAX_SEARCH_FILES_READ) {
          readCapHit = true;
          break;
        }
        filesOpened += 1;
        const contents = await ctx.port.readFile(candidate.path);
        // A file that vanished or refused to open is not a failed SEARCH — the
        // rest of the tree is still a useful answer.
        if (!contents.ok) continue;
        if (looksBinary(contents.value)) {
          skippedBinaryFiles += 1;
          continue;
        }
        const found = findMatchingLines(contents.value, input.containsText, {
          caseSensitive,
          maxMatches: MAX_MATCHES_PER_FILE,
          maxLineChars: MAX_MATCH_LINE_CHARS,
        });
        if (found.totalMatches === 0) continue;
        totalFiles += 1;
        mostMatchesInOneFile = Math.max(mostMatchesInOneFile, found.totalMatches);
        const truncated = found.totalMatches > found.matches.length;
        anyFileTruncated = anyFileTruncated || truncated;
        if (files.length < MAX_SEARCH_RESULT_FILES) {
          files.push({
            path: candidate.path,
            sizeBytes: candidate.sizeBytes,
            matches: found.matches,
            totalMatches: found.totalMatches,
            truncated,
          });
        }
      }

      const truncated = totalFiles > files.length || readCapHit || walk.value.truncated;
      const notice = buildSearchNotice({
        shown: files.length,
        totalFiles,
        truncated,
        readCapHit,
        walkTruncated: walk.value.truncated,
        anyFileTruncated,
        mostMatchesInOneFile,
        skippedBinaryFiles,
        skippedLargeFiles,
        literalHint:
          totalFiles === 0 &&
          input.containsText !== undefined &&
          looksLikeARegex(input.containsText),
      });

      return {
        ok: true as const,
        path: input.path,
        files,
        totalFiles,
        truncated,
        // Omitted at zero: a skip is exceptional, and a field that is almost
        // always `0` stops being read as a disclosure.
        ...(skippedBinaryFiles > 0 ? { skippedBinaryFiles } : {}),
        ...(skippedLargeFiles > 0 ? { skippedLargeFiles } : {}),
        ...(notice === null ? {} : { notice }),
      };
    },
  });

  // Built ONLY when an author port exists (see FsToolContext.spreadsheetAuthor):
  // a tool the model could call but that has no backend would burn a turn every
  // time it tried it, so its absence is invisible rather than a facade.
  const writeSheetTool =
    spreadsheetAuthor === undefined
      ? undefined
      : tool({
          description:
            'Create a spreadsheet file (.xlsx) inside a granted folder. Provide an absolute path ending in .xlsx and EITHER `rows` for a single sheet — an array of rows, each an array of cell values (text, numbers, true/false, or null for an empty cell) — OR `sheets` for several, each {name?, rows}. Optional per-sheet styles are {numberFormat?, bold?}; cellStyles is a grid of zero-based indexes into that sheet’s styles. Use bold styles for headers, columnWidths in character units, and frozen {rows, columns}. For one sheet these options go beside rows; for multiple sheets they go inside each sheet. Only the 1900 date system is supported; date1904:true is refused. For a live calculation, give a cell as {"formula":"SUM(B2:B6)"} with no leading "=". Overwrites the whole file, so when editing an existing workbook read it with sheet.read first and send back EVERY sheet, or the ones you omit are lost. This is the only way to produce a real .xlsx; fs.write only writes text.',
          inputSchema: writeSheetInputSchema,
          async execute(input: WriteSheetInput, control: ExecutionAbortOptions = {}) {
            // Both checks read no disk and disclose nothing, so they run before the
            // grant probe — a call that cannot work is refused without touching the
            // filesystem, and the model gets an authored sentence rather than a
            // bare out-of-grant on a path it was never going to be allowed to name.
            if (!hasXlsxExtension(input.path)) {
              return {
                ok: false as const,
                error: createSafeToolError('spreadsheet_path_not_xlsx'),
              };
            }
            if ((input.rows === undefined) === (input.sheets === undefined)) {
              return {
                ok: false as const,
                error: createSafeToolError('spreadsheet_sheets_ambiguous'),
              };
            }
            const allRows = input.sheets
              ? input.sheets.flatMap((sheet) => sheet.rows)
              : (input.rows ?? []);
            const totalCells = allRows.reduce((sum, row) => sum + row.length, 0);
            if (totalCells > MAX_SHEET_CELLS) {
              return { ok: false as const, error: createSafeToolError('spreadsheet_too_large') };
            }
            if (input.date1904 === true) {
              return {
                ok: false as const,
                error: createSafeToolError('spreadsheet_epoch_unsupported'),
              };
            }
            const workbook = sheetWorkbook(input);
            if (hasMisplacedSheetLayout(input) || !workbook.sheets.every(hasValidSheetLayout)) {
              return {
                ok: false as const,
                error: createSafeToolError('spreadsheet_layout_invalid'),
              };
            }
            const resolved = await resolveTarget(input.path);
            if (typeof resolved !== 'string') return resolved;
            // W6: `sheets` is the multi-tab form and `rows` the single-tab one.
            // Both build the SAME multi-sheet workbook, so there is one write
            // path — which is what keeps a round trip (read a workbook, change a
            // cell, write it back) from dropping every tab but the first.
            const result = await spreadsheetAuthor.writeXlsx(
              resolved,
              workbook,
              preconditionFor(resolved, control)
            );
            // A refused author observed nothing, so — like the text write — the
            // receipt must stand: a retry is measured against the bytes really on
            // disk, not against a sheet that never landed.
            if (!result.ok) return { ok: false as const, error: result.error };
            receipts.observed(resolved, result.value.contentHash);
            // NONE of these names is a bulk-content key the public sanitizer blanks
            // (`body`/`contents`/`data`/`raw`), so the outcome renders instead of
            // [REDACTED] (the fs.search trap). `bytesWritten` is the size, not bytes.
            return {
              ok: true as const,
              path: input.path,
              created: result.value.created,
              bytesWritten: result.value.bytesWritten,
              format: 'xlsx' as const,
              ...(result.value.notice === undefined ? {} : { notice: result.value.notice }),
            };
          },
        });

  return {
    'fs.read': attachGatedToolMetadata(readTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      // Reading is non-destructive; disk facts change nothing about the copy.
      summarize: (input) => summarizeRead(coercePath(input), ctx),
    }),
    'fs.write': attachGatedToolMetadata(writeTool, {
      permissionKey: 'fs.write',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeWrite(coercePath(input), ctx, facts),
      turnContext: async () => grantedFoldersNote(await offeredGrants(), ctx.homeDir),
    }),
    'fs.edit': attachGatedToolMetadata(editTool, {
      permissionKey: 'fs.edit',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeEdit(coercePath(input), ctx, facts),
    }),
    // Judged under the READ key rather than a key of its own. A listing is an
    // information-disclosure surface, but it discloses strictly LESS than
    // `fs.read` already may — names, kinds and sizes rather than bytes — across
    // exactly the same grant boundary, so it opens no path a read cannot
    // already open. A private `fs.list` key would match nothing in the compiled
    // defaults or card layers and fall through to the evaluator's `ask`
    // default, putting a card in front of every folder an agent tries to
    // explore; the standing grant that would silence it has no category, no
    // column and no surface to be granted from. Reads and listings are consented
    // to together because a folder grant is where both are actually decided.
    'fs.list': attachGatedToolMetadata(listTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeList(coercePath(input, UNKNOWN_FOLDER), ctx),
    }),
    // The read key again, and the "but a search is BULK" objection is worth
    // answering rather than waving away. A search reaches no path `fs.read`
    // cannot already open, across the identical grant boundary and through the
    // identical read port — and its capped result carries FEWER bytes than one
    // `fs.read` of a large file. What it changes is the number of tool calls a
    // sweep costs, not what a sweep can reach: the model could already do this
    // with fs.list and fs.read in a loop, so gating the efficient path while
    // allowing the slow one would buy nothing. The folder grant is where both
    // are actually consented to, and a private key would match nothing in the
    // compiled defaults, default to `ask`, and put a card in front of every
    // search with no category, column or surface to grant it from.
    'fs.search': attachGatedToolMetadata(searchTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeSearch(coerceSearchInput(input), ctx),
    }),
    // Authoring a spreadsheet IS a file write: it is judged under `fs.write`
    // (and reclassified to `fs.overwrite` by its summary when the target already
    // exists), so a standing "allow file writes" grant covers it and the
    // overwrite gate governs replacing an existing sheet exactly as it governs a
    // text overwrite. Present only when an author port was wired.
    ...(writeSheetTool === undefined
      ? {}
      : {
          'fs.write_sheet': attachGatedToolMetadata(writeSheetTool, {
            permissionKey: 'fs.write',
            riskProfile: 'medium',
            summarize: (input, facts) => summarizeWriteSheet(coercePath(input), ctx, facts),
          }),
        }),
  };
}

/** One file a search matched, with a bounded excerpt of why. */
interface SearchResultFile {
  readonly path: string;
  readonly sizeBytes: number;
  /** Empty for a name-only search, which opens no file at all. */
  readonly matches: readonly LineMatch[];
  readonly totalMatches: number;
  /** True when this file holds more matching lines than are shown. */
  readonly truncated: boolean;
}

/**
 * Everything a cap or a skip removed, as one sentence for the model reading
 * prose — the counts and flags on the result say the same thing to anything
 * reading the shape. Returns null when the search was exhaustive and clean,
 * because a notice that is always present is a notice nobody reads.
 */
function buildSearchNotice(facts: {
  readonly shown: number;
  readonly totalFiles: number;
  readonly truncated: boolean;
  readonly readCapHit: boolean;
  readonly walkTruncated: boolean;
  readonly anyFileTruncated: boolean;
  readonly mostMatchesInOneFile: number;
  readonly skippedBinaryFiles: number;
  readonly skippedLargeFiles: number;
  readonly literalHint: boolean;
}): string | null {
  const clauses: string[] = [];
  if (facts.totalFiles > facts.shown) {
    clauses.push(
      `Showing the first ${facts.shown} of ${facts.totalFiles} matching files; narrow the folder or the name pattern to reach the rest.`
    );
  }
  if (facts.anyFileTruncated) {
    clauses.push(
      `Some files hold more matching lines than are shown (up to ${facts.mostMatchesInOneFile} in one file).`
    );
  }
  if (facts.readCapHit) {
    clauses.push(
      `Only the first ${MAX_SEARCH_FILES_READ} files were opened; add a name pattern to narrow what is searched.`
    );
  }
  if (facts.walkTruncated) {
    clauses.push('This folder was too large to search completely; search a subfolder instead.');
  }
  if (facts.skippedBinaryFiles > 0) {
    clauses.push(`Skipped ${facts.skippedBinaryFiles} binary file(s), which are not searchable.`);
  }
  if (facts.skippedLargeFiles > 0) {
    clauses.push(
      `Skipped ${facts.skippedLargeFiles} file(s) above the ${MAX_SEARCH_FILE_BYTES} byte size limit.`
    );
  }
  if (facts.literalHint) {
    clauses.push(
      'The text was matched literally, not as a pattern — a regular expression will not match here.'
    );
  }
  return clauses.length === 0 ? null : clauses.join(' ');
}

/** Strip the search root from an absolute path to get the glob subject. */
function relativeTo(rootPrefix: string, path: string): string {
  return path.startsWith(rootPrefix) ? path.slice(rootPrefix.length) : path;
}

/** Best-effort search-input extraction for summaries; never throws. */
function coerceSearchInput(input: unknown): FsSearchSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  const record = input as Record<string, unknown>;
  return {
    path: record.path,
    containsText: record.containsText,
    namePattern: record.namePattern,
  };
}

const UNKNOWN_FILE = '(unknown file)';
const UNKNOWN_FOLDER = '(unknown folder)';

/** Best-effort path extraction for summaries; never throws on odd input. */
function coercePath(input: unknown, fallback: string = UNKNOWN_FILE): string {
  if (typeof input === 'object' && input !== null && 'path' in input) {
    const path = (input as { path: unknown }).path;
    if (typeof path === 'string' && path.length > 0) return path;
  }
  return fallback;
}
