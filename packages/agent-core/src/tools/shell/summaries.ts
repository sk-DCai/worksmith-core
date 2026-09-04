// The approval card for `shell.run`. Same rules as the fs cards
// (w3-design.md §D8/§E): banned-vocabulary-clean copy, no raw tool id, and the
// model never authors the sentence — the tool does.
//
// One rule matters more here than anywhere else. F-11 was the write card saying
// "Save a NEW file X" while the run replaced an irreplaceable one, because the
// card was authored from tool input and the effect was decided from disk. The
// card below cannot drift the same way, and not because it is careful: it and
// the runner read the SAME `resolveCommand`, so what the card shows is the exact
// argv the runner is handed. A policy that ever adds an argument makes it appear
// on the card by construction rather than by anyone remembering to.
//
// WS-35: the argv is no longer in the QUESTION. "Run “git log --oneline -20” in
// ~/Projects/Worksmith?" asks a non-technical reader to consent to a string they
// cannot read, so the question now says what kind of thing will happen and in
// which folder, and the exact line stays in `redactedArgs.command` — where the
// card's "Show command" disclosure and the Log drill-in both read it. The F-11
// guarantee is unchanged; only which line of the card carries it moved.

import { echoToolArgument, friendlyPath } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { resolveCommand } from './command-policy.js';

const POSIX_SEP = '/';
const UNKNOWN_FOLDER = '(unknown folder)';

/**
 * What the question calls the folder when the call carries no usable path.
 * A sentence a non-technical reader can finish, rather than "(unknown folder)"
 * — which is a placeholder, not an answer.
 */
const WORKING_FOLDER = 'the folder it is working in';

/** Longest folder NAME the question will print before it is clipped. */
const MAX_FOLDER_NAME_CHARS = 40;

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
      question: `Run a ${resolution.command.command} command in ${folderName(source.path)}?`,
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
  return {
    question: `The agent tried to run something in ${folderName(source.path)} that is not one this agent may run. Let it keep going?`,
    redactedArgs: { path: folder, ...(attempted === null ? {} : { command: attempted }) },
    riskProfile: 'high',
  };
}

/**
 * The folder's own NAME — "Worksmith", never "~/Projects/Worksmith" (DS-05:
 * nothing the runtime knows as a path reaches the screen unformatted).
 *
 * The full path is not lost: it stays in `redactedArgs.path`, which the card
 * renders behind its disclosure and the Log drill-in shows in full. What
 * changes is the SENTENCE the user is asked to answer — a folder they can
 * recognise instead of a path they have to parse.
 *
 * Bounded and flattened like every other echo on this card: a directory name is
 * user-chosen rather than model-authored, but it still reaches a rendered
 * sentence, and a name carrying a newline could split that sentence in two.
 */
function folderName(path: unknown): string {
  if (typeof path !== 'string') return WORKING_FOLDER;
  const trimmed = path.replace(/\/+$/u, '');
  const name = trimmed.slice(trimmed.lastIndexOf(POSIX_SEP) + 1);
  return echoToolArgument(name, MAX_FOLDER_NAME_CHARS) ?? WORKING_FOLDER;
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
