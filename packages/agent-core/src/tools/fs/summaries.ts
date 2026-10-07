// Plain-language question builders for the fs tools' approval cards. The model
// never authors these — the tool does. Copy MUST stay banned-vocabulary-clean
// (w3-design.md §D8/§E): no `session`, `MCP`, `token`, `sandbox`, `prompt`,
// `cron`, `webhook`, `API key`, and never a raw tool id in the question.
//
// A QUESTION NAMES THE OBJECT AND THE PLACE, NEVER THE PATH (C-29). The
// sentence used to carry the whole absolute path, and the `Path` row directly
// beneath it then printed the same characters again — so a card asking to save
// one small file was mostly one long path, said twice, wrapping mid-token. The
// place is now named by `describeParentFolder`: the granted folder it sits in,
// `~/…` under home, or the folder's own name. The location belongs to the rows,
// and `redactedArgs` still carries it verbatim — that value is what recovers
// the grant target after a restart (`grant-target.ts`), so its shape is
// deliberately untouched by any of this.

import type { ToolSummary } from '../tool-metadata.js';
import {
  describeFolder,
  describeParentFolder,
  type FolderDisplay,
  homeRelativePath,
  splitPath,
} from './path-display.js';
import { FS_OVERWRITE_PERMISSION_KEY, type FsTargetFacts } from './permission-keys.js';

export type { FolderDisplay, FolderDisplayOptions } from './path-display.js';
export type { ToolSummary };

/**
 * Words that must never appear in a rendered approval question. Kept lowercase;
 * assertions compare against a lowercased question. Note: a user-chosen file or
 * folder NAME is echoed verbatim and is out of scope for this ban — the ban
 * governs the copy WE add.
 */
export const BANNED_SUMMARY_VOCABULARY = [
  'session',
  'mcp',
  'token',
  'sandbox',
  'prompt',
  'cron',
  'webhook',
  'api key',
] as const;

/**
 * What the fs summaries need in order to NAME a place: this machine's home
 * directory and the folders the agent was granted. Both are optional — a
 * summary with neither still asks a true question, it just names the folder
 * rather than placing it.
 */
export interface FsSummaryContext {
  readonly homeDir?: string;
  /**
   * This agent's folder grants — the same value (and the same live source) the
   * tools themselves resolve paths against, so a tool set passes its own
   * context straight in and a folder revoked mid-run stops naming itself on the
   * very next card (F-13).
   */
  readonly grants?:
    | readonly { readonly path: string }[]
    | (() => readonly { readonly path: string }[]);
}

/** The grant roots a card may name a folder by, resolved live. */
function workspaceRoots(context: FsSummaryContext): readonly string[] {
  const grants = typeof context.grants === 'function' ? context.grants() : (context.grants ?? []);
  return grants.map((grant) => grant.path);
}

/** Where an object SITS, named for the question and for the detail row. */
function folderOf(path: string, context: FsSummaryContext): FolderDisplay {
  return describeParentFolder(path, {
    ...(context.homeDir === undefined ? {} : { homeDir: context.homeDir }),
    workspaceRoots: workspaceRoots(context),
  });
}

/** The same, for the tools whose target IS a folder. */
function folderTarget(path: string, context: FsSummaryContext): FolderDisplay {
  return describeFolder(path, {
    ...(context.homeDir === undefined ? {} : { homeDir: context.homeDir }),
    workspaceRoots: workspaceRoots(context),
  });
}

/** Shorten an absolute path for display, collapsing the home directory to `~`. */
export function friendlyPath(path: string, homeDir?: string): string {
  return homeRelativePath(path, homeDir);
}

/** ` in Acme / Drafts`, or nothing at all when there is no folder to name. */
function placeClause(label: string, preposition: 'in' | 'from'): string {
  return label.length === 0 ? '' : ` ${preposition} ${label}`;
}

/**
 * The card copy for saving a file. When `facts.targetExists` is true the write
 * DESTROYS bytes that are already there, so the question says so, the risk rises
 * to high, and the call is reclassified onto the destructive permission key
 * (E2E findings F-10/F-11: the card claimed "a new file" while the run replaced
 * an irreplaceable one, and inside a writable grant no card appeared at all).
 * `undefined` facts mean the target was never probed and preserve the original
 * create wording.
 */
export function summarizeWrite(
  path: string,
  context: FsSummaryContext = {},
  facts?: FsTargetFacts
): ToolSummary {
  const { name } = splitPath(path);
  const where = placeClause(folderOf(path, context).label, 'in');
  const redactedArgs = { path: friendlyPath(path, context.homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Replace the existing file ${name}${where}? Its current contents will be lost.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  return {
    question: `Save a new file ${name}${where}?`,
    redactedArgs,
    riskProfile: 'medium',
  };
}

/**
 * The card copy for changing a file. `fs.edit` takes the FULL replacement
 * contents, so on an existing file it is exactly as destructive as a write and
 * reclassifies identically — otherwise it would be the bypass around the
 * overwrite gate. On a missing target it is a create, and says so.
 */
export function summarizeEdit(
  path: string,
  context: FsSummaryContext = {},
  facts?: FsTargetFacts
): ToolSummary {
  const { name } = splitPath(path);
  const where = placeClause(folderOf(path, context).label, 'in');
  const redactedArgs = { path: friendlyPath(path, context.homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Change ${name}${where}? Its current contents will be replaced.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  if (facts?.targetExists === false) {
    return {
      question: `Save a new file ${name}${where}?`,
      redactedArgs,
      riskProfile: 'medium',
    };
  }
  return {
    question: `Change ${name}${where}?`,
    redactedArgs,
    riskProfile: 'medium',
  };
}

/**
 * The card copy for authoring a spreadsheet. It names the real artifact — a
 * spreadsheet, by its file name — so the approval and the receipt both say what
 * was actually produced, never "a file" (the honesty rail the whole program
 * cares about). On an existing target it DESTROYS the current sheet, so the
 * wording, the risk and the permission key move exactly as a text overwrite
 * does (F-10/F-11): a spreadsheet author must not be the bypass around the
 * overwrite gate.
 */
export function summarizeWriteSheet(
  path: string,
  context: FsSummaryContext = {},
  facts?: FsTargetFacts
): ToolSummary {
  const { name } = splitPath(path);
  const where = placeClause(folderOf(path, context).label, 'in');
  const redactedArgs = { path: friendlyPath(path, context.homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Replace the existing spreadsheet ${name}${where}? Its current contents will be lost.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  return {
    question: `Create a spreadsheet ${name}${where}?`,
    redactedArgs,
    riskProfile: 'medium',
  };
}

export function summarizeRead(path: string, context: FsSummaryContext = {}): ToolSummary {
  const { name } = splitPath(path);
  const where = placeClause(folderOf(path, context).label, 'from');
  return {
    question: `Read ${name}${where}?`,
    redactedArgs: { path: friendlyPath(path, context.homeDir) },
    riskProfile: 'low',
  };
}

/**
 * The card copy for enumerating a folder. Unlike a write, this wording cannot
 * be made untrue by disk state (F-11): the effect is the same enumeration
 * whatever is in there, so the summary takes no {@link FsTargetFacts} and the
 * gate has nothing it needs to probe. It names the FOLDER, not a file inside
 * it, and promises one level — the tool never descends, so the card must not
 * imply it does.
 */
export function summarizeList(path: string, context: FsSummaryContext = {}): ToolSummary {
  const folder = folderTarget(path, context);
  return {
    question: `List the files and folders in ${folder.label.length === 0 ? folder.path : folder.label}?`,
    redactedArgs: { path: folder.path },
    riskProfile: 'low',
  };
}

/** Longest echo of a model-supplied filter that may reach the card. */
const MAX_ECHOED_PATTERN_CHARS = 40;

const UNKNOWN_FOLDER = '(unknown folder)';

/**
 * C0 and DEL. Matching control characters is the point here — they are exactly
 * what must not reach a rendered card, where a newline or a carriage return
 * could split our sentence and let a tool argument pose as our copy.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the purpose.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]+/gu;

/**
 * Bound a MODEL-authored string before it lands on the approval card.
 *
 * A path echoed into a card is user-chosen; a search filter or a command is
 * not — both are written by the model, and the card is the one surface the user
 * has to judge the call by. Left raw, a filter could carry newlines that break the sentence
 * apart, control characters, or several hundred characters of text shaped like
 * instructions to whoever is reading. Flattened, bounded and quoted, it is an
 * argument preview and can be nothing else.
 */
export function echoToolArgument(
  value: unknown,
  maxChars: number = MAX_ECHOED_PATTERN_CHARS
): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const flattened = value.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim();
  if (flattened.length === 0) return null;
  return flattened.length <= maxChars ? flattened : `${flattened.slice(0, maxChars)}…`;
}

/** The `fs.search` input the card needs, read defensively from unknown input. */
export interface FsSearchSummaryInput {
  readonly path?: unknown;
  readonly containsText?: unknown;
  readonly namePattern?: unknown;
}

/**
 * The card copy for searching a folder. Like a listing and unlike a write, the
 * effect does not vary with disk state, so the wording is authored from input
 * alone and stays true (F-11).
 *
 * The two filters produce three honest sentences rather than one vague one. A
 * name-only search opens NO file, so it says "Find files matching …" — reading
 * "Search the files … for …" over a call that never looks inside one would
 * overstate the act, which is the F-11 mistake pointed the other way.
 */
export function summarizeSearch(
  input: FsSearchSummaryInput,
  context: FsSummaryContext = {}
): ToolSummary {
  const rawPath = typeof input.path === 'string' && input.path.length > 0 ? input.path : null;
  const described = rawPath === null ? null : folderTarget(rawPath, context);
  const folder =
    described === null || described.label.length === 0 ? UNKNOWN_FOLDER : described.label;
  const containsText = echoToolArgument(input.containsText);
  const namePattern = echoToolArgument(input.namePattern);
  const redactedArgs = {
    path: described === null ? UNKNOWN_FOLDER : described.path,
    ...(containsText === null ? {} : { containsText }),
    ...(namePattern === null ? {} : { namePattern }),
  };

  if (containsText === null && namePattern !== null) {
    return {
      question: `Find files matching “${namePattern}” in ${folder}?`,
      redactedArgs,
      riskProfile: 'low',
    };
  }
  const scope = namePattern === null ? 'the files' : `the files matching “${namePattern}”`;
  const target = containsText === null ? '' : ` for “${containsText}”`;
  return {
    question: `Search ${scope} in ${folder}${target}?`,
    redactedArgs,
    riskProfile: 'low',
  };
}
