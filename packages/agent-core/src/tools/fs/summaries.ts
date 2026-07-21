// Plain-language question builders for the fs tools' approval cards. The model
// never authors these — the tool does. Copy MUST stay banned-vocabulary-clean
// (w3-design.md §D8/§E): no `session`, `MCP`, `token`, `sandbox`, `prompt`,
// `cron`, `webhook`, `API key`, and never a raw tool id in the question.

import type { RiskProfile } from '@worksmith/protocol';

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

/** The display-safe summary a gated tool attaches to its approval request. */
export interface ToolSummary {
  /** Plain-language question shown verbatim on the approval card. */
  readonly question: string;
  /** Redacted, render-safe argument preview. */
  readonly redactedArgs: Readonly<Record<string, unknown>>;
  readonly riskProfile: RiskProfile;
}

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

export function summarizeWrite(path: string, homeDir?: string): ToolSummary {
  const { name } = splitPath(path);
  return {
    question: `Save a new file ${name} in ${friendlyFolder(path, homeDir)}?`,
    redactedArgs: { path: friendlyPath(path, homeDir) },
    riskProfile: 'medium',
  };
}

export function summarizeEdit(path: string, homeDir?: string): ToolSummary {
  const { name } = splitPath(path);
  return {
    question: `Change ${name} in ${friendlyFolder(path, homeDir)}?`,
    redactedArgs: { path: friendlyPath(path, homeDir) },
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
