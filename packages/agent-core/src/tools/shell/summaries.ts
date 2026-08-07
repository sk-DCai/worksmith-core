// The approval card for `shell.run`. Same rules as the fs cards
// (w3-design.md §D8/§E): banned-vocabulary-clean copy, no raw tool id, and the
// model never authors the sentence — the tool does.
//
// One rule matters more here than anywhere else. F-11 was the write card saying
// "Save a NEW file X" while the run replaced an irreplaceable one, because the
// card was authored from tool input and the effect was decided from disk. The
// card below cannot drift the same way, and not because it is careful: it and
// the runner read the SAME `resolveCommand`, so the sentence quotes the exact
// argv the runner is handed. A policy that ever adds an argument makes it appear
// on the card by construction rather than by anyone remembering to.

import { echoToolArgument, friendlyPath } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { resolveCommand } from './command-policy.js';

const POSIX_SEP = '/';
const UNKNOWN_FOLDER = '(unknown folder)';

/**
 * Longer than the fs cards' 40-character filter echo, because a command line is
 * the WHOLE subject of this card rather than one filter inside a sentence that
 * already names the folder. Still bounded: this is an argument preview, not a
 * place for several hundred characters of model-authored text shaped like
 * instructions to whoever is reading.
 */
const MAX_ECHOED_COMMAND_CHARS = 120;

/** The `shell.run` input the card needs, read defensively from unknown input. */
export interface ShellRunSummaryInput {
  readonly path?: unknown;
  readonly command?: unknown;
  readonly args?: unknown;
}

/**
 * The card copy for running a command.
 *
 * Always `high`: the risk is not a property of the particular program. What the
 * user is consenting to is a process starting on their computer, and the folder
 * grant bounds only where it starts — which is the honest reason this never
 * drops to `medium` the way a write inside a granted folder does.
 */
export function summarizeShellRun(input: unknown, homeDir?: string): ToolSummary {
  const source = coerceShellInput(input);
  const folder = folderOf(source.path, homeDir);
  const resolution = resolveCommand({
    command: source.command,
    args: source.args,
    workingDirectory: typeof source.path === 'string' ? source.path : '',
  });

  if (resolution.allowed) {
    const line = echoToolArgument(resolution.command.line, MAX_ECHOED_COMMAND_CHARS) ?? '';
    return {
      question: `Run “${line}” in ${folder}?`,
      redactedArgs: { path: folder, command: line },
      riskProfile: 'high',
    };
  }

  // F-12's principle applied to the allowlist: never put a question to the user
  // whose answer cannot change the outcome. The gate short-circuits this case
  // before a card is raised, but the decorator path can still reach the summary,
  // and a sentence that said "Run X?" over a call that will be refused whatever
  // they answer is the F-11 mistake pointed the other way.
  const attempted = echoToolArgument(attemptedLine(source), MAX_ECHOED_COMMAND_CHARS);
  const subject = attempted === null ? 'a command' : `“${attempted}”`;
  return {
    question: `The agent tried ${subject} in ${folder}, which is not one this agent may run. Let it keep going?`,
    redactedArgs: { path: folder, ...(attempted === null ? {} : { command: attempted }) },
    riskProfile: 'high',
  };
}

/** What the model asked for, before the allowlist had an opinion about it. */
function attemptedLine(source: ShellRunSummaryInput): string | null {
  if (typeof source.command !== 'string' || source.command.length === 0) return null;
  const args = Array.isArray(source.args)
    ? source.args.filter((value): value is string => typeof value === 'string')
    : [];
  return [source.command, ...args].join(' ');
}

function folderOf(path: unknown, homeDir?: string): string {
  if (typeof path !== 'string' || path.length === 0) return UNKNOWN_FOLDER;
  const trimmed = path.length > 1 && path.endsWith(POSIX_SEP) ? path.slice(0, -1) : path;
  return friendlyPath(trimmed, homeDir);
}

/** Best-effort input extraction for the card; never throws on odd input. */
export function coerceShellInput(input: unknown): ShellRunSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  const record = input as Record<string, unknown>;
  return { path: record.path, command: record.command, args: record.args };
}
