// Plain-language question builders for the fs tools' approval cards. The model
// never authors these — the tool does. Copy MUST stay banned-vocabulary-clean
// (w3-design.md §D8/§E): no `session`, `MCP`, `token`, `sandbox`, `prompt`,
// `cron`, `webhook`, `API key`, and never a raw tool id in the question.

import type { ToolSummary } from '../tool-metadata.js';
import { FS_OVERWRITE_PERMISSION_KEY, type FsTargetFacts } from './permission-keys.js';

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

const POSIX_SEP = '/';

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const trimmed = path.endsWith(POSIX_SEP) ? path.slice(0, -1) : path;
  const lastSep = trimmed.lastIndexOf(POSIX_SEP);
  if (lastSep < 0) return { dir: '', name: trimmed };
  return { dir: trimmed.slice(0, lastSep), name: trimmed.slice(lastSep + 1) };
}

/** Shorten an absolute path for display, collapsing the home directory to `~`. */
export function friendlyPath(path: string, homeDir?: string): string {
  if (!homeDir) return path;
  const home = homeDir.endsWith(POSIX_SEP) ? homeDir.slice(0, -1) : homeDir;
  if (path === home) return '~';
  if (path.startsWith(`${home}${POSIX_SEP}`)) return `~${path.slice(home.length)}`;
  return path;
}

function friendlyFolder(path: string, homeDir?: string): string {
  const { dir } = splitPath(path);
  const friendly = friendlyPath(dir, homeDir);
  return friendly.endsWith(POSIX_SEP) ? friendly : `${friendly}${POSIX_SEP}`;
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
export function summarizeWrite(path: string, homeDir?: string, facts?: FsTargetFacts): ToolSummary {
  const { name } = splitPath(path);
  const folder = friendlyFolder(path, homeDir);
  const redactedArgs = { path: friendlyPath(path, homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Replace the existing file ${name} in ${folder}? Its current contents will be lost.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  return {
    question: `Save a new file ${name} in ${folder}?`,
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
export function summarizeEdit(path: string, homeDir?: string, facts?: FsTargetFacts): ToolSummary {
  const { name } = splitPath(path);
  const folder = friendlyFolder(path, homeDir);
  const redactedArgs = { path: friendlyPath(path, homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Change ${name} in ${folder}? Its current contents will be replaced.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  if (facts?.targetExists === false) {
    return {
      question: `Save a new file ${name} in ${folder}?`,
      redactedArgs,
      riskProfile: 'medium',
    };
  }
  return {
    question: `Change ${name} in ${folder}?`,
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
  homeDir?: string,
  facts?: FsTargetFacts
): ToolSummary {
  const { name } = splitPath(path);
  const folder = friendlyFolder(path, homeDir);
  const redactedArgs = { path: friendlyPath(path, homeDir) };
  if (facts?.targetExists === true) {
    return {
      question: `Replace the existing spreadsheet ${name} in ${folder}? Its current contents will be lost.`,
      redactedArgs,
      riskProfile: 'high',
      permissionKey: FS_OVERWRITE_PERMISSION_KEY,
    };
  }
  return {
    question: `Create a spreadsheet ${name} in ${folder}?`,
    redactedArgs,
    riskProfile: 'medium',
  };
}

export function summarizeRead(path: string, homeDir?: string): ToolSummary {
  const { name } = splitPath(path);
  return {
    question: `Read ${name} from ${friendlyFolder(path, homeDir)}?`,
    redactedArgs: { path: friendlyPath(path, homeDir) },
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
export function summarizeList(path: string, homeDir?: string): ToolSummary {
  const trimmed = path.length > 1 && path.endsWith(POSIX_SEP) ? path.slice(0, -1) : path;
  const folder = friendlyPath(trimmed, homeDir);
  return {
    question: `List the files and folders in ${folder}?`,
    redactedArgs: { path: folder },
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
export function summarizeSearch(input: FsSearchSummaryInput, homeDir?: string): ToolSummary {
  const rawPath = typeof input.path === 'string' && input.path.length > 0 ? input.path : null;
  const trimmed =
    rawPath !== null && rawPath.length > 1 && rawPath.endsWith(POSIX_SEP)
      ? rawPath.slice(0, -1)
      : rawPath;
  const folder = trimmed === null ? UNKNOWN_FOLDER : friendlyPath(trimmed, homeDir);
  const containsText = echoToolArgument(input.containsText);
  const namePattern = echoToolArgument(input.namePattern);
  const redactedArgs = {
    path: folder,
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
