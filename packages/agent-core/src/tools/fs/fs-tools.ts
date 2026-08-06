// The folder-grant-scoped filesystem tools: fs.read, fs.write, fs.edit, fs.list.
// Defined as pure AI-SDK `tool()` factories (the repo pins ai@7). agent-core is
// electron/node:fs-free — every `execute` calls the injected FileWorkspacePort
// only, and the *permission decision* is NOT here: it happens at the
// ToolLifecyclePort.beforeExecute gate (w3-design.md §D1/§D3). Each tool
// declares a permissionKey, riskProfile, and a `summarize(input)` that authors
// the plain-language approval card.

import { createSafeToolError, type FolderGrant, type RiskProfile } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import type { FsToolContext } from './file-workspace-port.js';
import type { FsPermissionKey, FsTargetFacts } from './permission-keys.js';
import {
  summarizeEdit,
  summarizeList,
  summarizeRead,
  summarizeWrite,
  type ToolSummary,
} from './summaries.js';

export type { FsPermissionKey } from './permission-keys.js';

/**
 * Non-model-facing metadata attached to each fs tool, read by the gating layer
 * (S5) via {@link getFsToolMetadata}. Kept off the AI-SDK tool surface — stored
 * on a non-enumerable Symbol so it is invisible to the model and to JSON.
 */
export interface FsToolMetadata {
  /** The tool's DECLARED key; a single call may reclassify via the summary. */
  readonly permissionKey: FsPermissionKey;
  readonly riskProfile: RiskProfile;
  /**
   * Author the plain-language approval question from validated tool input plus
   * whatever the gate could learn about the target on disk. `facts` is optional
   * so an un-probed caller keeps the input-only wording.
   */
  summarize(input: unknown, facts?: FsTargetFacts): ToolSummary;
}

const FS_TOOL_METADATA_PROPERTY = Symbol.for('worksmith.tool.fs-metadata');

function attachFsToolMetadata<TTool extends object>(
  toolDefinition: TTool,
  metadata: FsToolMetadata
): TTool {
  return Object.defineProperty({ ...toolDefinition }, FS_TOOL_METADATA_PROPERTY, {
    value: metadata,
    enumerable: false,
    configurable: false,
  }) as TTool;
}

/** Read the non-model-facing fs metadata off a tool, or undefined. */
export function getFsToolMetadata(toolDefinition: unknown): FsToolMetadata | undefined {
  if (
    (typeof toolDefinition !== 'object' && typeof toolDefinition !== 'function') ||
    toolDefinition === null
  ) {
    return undefined;
  }
  const value = (toolDefinition as Record<symbol, unknown>)[FS_TOOL_METADATA_PROPERTY];
  return isFsToolMetadata(value) ? value : undefined;
}

function isFsToolMetadata(value: unknown): value is FsToolMetadata {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as FsToolMetadata).permissionKey === 'string' &&
    typeof (value as FsToolMetadata).summarize === 'function'
  );
}

const MAX_PATH_LENGTH = 4_096;
const MAX_CONTENTS_BYTES = 1_000_000;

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

const pathSchema = z.string().min(1).max(MAX_PATH_LENGTH);
const contentsSchema = z.string().max(MAX_CONTENTS_BYTES, 'File contents exceed the maximum size.');

const readInputSchema = z.object({ path: pathSchema }).strict();
const writeInputSchema = z.object({ path: pathSchema, contents: contentsSchema }).strict();
const editInputSchema = z.object({ path: pathSchema, contents: contentsSchema }).strict();
// `path` and nothing else, deliberately: the gate's target extraction, the
// disk probe and the folder-grant preflight all read `input.path`, so an fs
// tool that named its target anything else would slip past all three.
const listInputSchema = z.object({ path: pathSchema }).strict();

type ReadInput = z.infer<typeof readInputSchema>;
type WriteInput = z.infer<typeof writeInputSchema>;
type EditInput = z.infer<typeof editInputSchema>;
type ListInput = z.infer<typeof listInputSchema>;

const OUT_OF_GRANT = {
  ok: false as const,
  error: createSafeToolError('out_of_grant'),
};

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
 * Build the fs ToolSet bound to a run's context. The returned tools use AI-SDK
 * `tool()` so they slot into the existing ToolSet chain; the fs metadata rides
 * on a non-enumerable Symbol read by the gating layer.
 */
export function buildFsTools(ctx: FsToolContext): ToolSet {
  // Grants may be a LIVE source: a folder revoked mid-run must stop the very
  // next call, so nothing here may snapshot the list (E2E finding F-13).
  const grantsNow = (): readonly FolderGrant[] =>
    typeof ctx.grants === 'function' ? ctx.grants() : ctx.grants;

  const readTool = tool({
    description:
      'Read the contents of a file the agent has been granted access to. Provide an absolute path.',
    inputSchema: readInputSchema,
    async execute(input: ReadInput) {
      const resolved = await ctx.port.resolveWithinGrant(input.path, grantsNow());
      if (resolved === null) return OUT_OF_GRANT;
      const result = await ctx.port.readFile(resolved);
      return result.ok
        ? { ok: true as const, path: input.path, contents: result.value }
        : { ok: false as const, error: result.error };
    },
  });

  const writeTool = tool({
    description:
      'Save a new file (or overwrite an existing one) inside a granted folder. Provide an absolute path and the full file contents.',
    inputSchema: writeInputSchema,
    async execute(input: WriteInput) {
      const resolved = await ctx.port.resolveWithinGrant(input.path, grantsNow());
      if (resolved === null) return OUT_OF_GRANT;
      const result = await ctx.port.writeFile(resolved, input.contents);
      return result.ok
        ? {
            ok: true as const,
            path: input.path,
            created: result.value.created,
            bytesWritten: result.value.bytesWritten,
          }
        : { ok: false as const, error: result.error };
    },
  });

  const editTool = tool({
    description:
      'Change the contents of an existing file inside a granted folder. Provide an absolute path and the full replacement contents.',
    inputSchema: editInputSchema,
    async execute(input: EditInput) {
      const resolved = await ctx.port.resolveWithinGrant(input.path, grantsNow());
      if (resolved === null) return OUT_OF_GRANT;
      const before = await ctx.port.readFile(resolved);
      const previousContents = before.ok ? before.value : '';
      const result = await ctx.port.writeFile(resolved, input.contents);
      if (!result.ok) return { ok: false as const, error: result.error };
      const diffstat = computeLineDiffstat(previousContents, input.contents);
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
      const resolved = await ctx.port.resolveWithinGrant(input.path, grantsNow());
      if (resolved === null) return OUT_OF_GRANT;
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

  return {
    'fs.read': attachFsToolMetadata(readTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      // Reading is non-destructive; disk facts change nothing about the copy.
      summarize: (input) => summarizeRead(coercePath(input), ctx.homeDir),
    }),
    'fs.write': attachFsToolMetadata(writeTool, {
      permissionKey: 'fs.write',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeWrite(coercePath(input), ctx.homeDir, facts),
    }),
    'fs.edit': attachFsToolMetadata(editTool, {
      permissionKey: 'fs.edit',
      riskProfile: 'medium',
      summarize: (input, facts) => summarizeEdit(coercePath(input), ctx.homeDir, facts),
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
    'fs.list': attachFsToolMetadata(listTool, {
      permissionKey: 'fs.read',
      riskProfile: 'low',
      summarize: (input) => summarizeList(coercePath(input, UNKNOWN_FOLDER), ctx.homeDir),
    }),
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
