// The allowlist. This module IS the security boundary of `shell.run`: it decides
// which program runs, which arguments reach it, and what environment it sees.
// Everything else in the slice is plumbing around the answer it gives.
//
// ALLOWLIST, NOT BLOCKLIST. A blocklist over command execution is unwinnable and
// the reasons are not exotic — `bash -c`, `$(…)`, backticks, `;`, a symlinked
// binary, an alias, `env X=Y prog`, a wrapper script. But the sharpest argument
// is the one nobody thinks of in advance: `git log --output=<file>` writes the
// command's output to any path it likes. It is a DIFF option, so `log`, `diff`
// and `show` all take it, and no reviewer auditing "read-only git subcommands"
// would list it. A blocklist has to have heard of it. An allowlist never does.
//
// The same logic applies one level down, which is why arguments are enumerated
// rather than filtered: `git -c core.pager='sh -c id' log` is arbitrary code
// execution through a subcommand everyone would call read-only.
//
// WHAT THIS CANNOT PROMISE. The allowlist bounds the program and its arguments.
// It does not bound the program's own CONFIGURATION: git always reads the
// repository's `.git/config`, and three of its keys name a program git will
// execute (`core.fsmonitor`, `core.hooksPath`, `diff.external`). Those three are
// overridden below, but the general shape of the risk — a program in a folder
// the user granted, reading configuration from that same folder — is inherent
// and is the reason this list is one entry long.

import type { SafeToolErrorReason } from '@worksmith/protocol';

/**
 * Wall clock. Generous enough for `git log` over a large history and short
 * enough that a stuck command does not hold a turn open; the run is killed at
 * it, process group and all, rather than being left to finish quietly.
 */
export const SHELL_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Characters KEPT per stream. Command output goes straight into the model's
 * context, so this is a context budget rather than a memory one — roughly a
 * long file, well past any listing a person would read. Whatever it cuts is
 * DISCLOSED on an otherwise successful result (`fs.list`'s pattern), because
 * output that looks complete but is not would have the model conclude a command
 * printed nothing more when it merely stopped being recorded.
 */
export const MAX_COMMAND_OUTPUT_CHARS = 20_000;

/** Arguments one call may carry. Every allowed invocation fits far inside this. */
export const MAX_COMMAND_ARGS = 16;
/** Characters in one argument. A revision or a flag is short; a payload is not. */
export const MAX_COMMAND_ARG_CHARS = 256;

/** Every program that may run, in the order the refusal reports them. */
export const ALLOWED_COMMANDS = ['git'] as const;

/**
 * The `PATH` the child is given. Fixed, absolute, no `.`, and it is the ONLY
 * path the runner resolves a program against — so the program that runs is the
 * one in a system directory, not one earlier on the user's own `PATH`.
 */
export const TRUSTED_PATH_DIRECTORIES = [
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
] as const;

/** Which refusals this module can produce; each is a catalog reason. */
export type CommandRefusalReason = Extract<
  SafeToolErrorReason,
  'command_not_allowed' | 'command_arguments_not_allowed' | 'command_is_not_a_shell'
>;

/** A call the allowlist accepted, resolved once and read by both the card and the runner. */
export interface ResolvedCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** `git log --oneline` — the exact argv, joined, for the approval card. */
  readonly line: string;
  /** The child's COMPLETE environment. Nothing is inherited. */
  readonly env: Readonly<Record<string, string>>;
}

export type CommandResolution =
  | { readonly allowed: true; readonly command: ResolvedCommand }
  | { readonly allowed: false; readonly reason: CommandRefusalReason };

export interface ResolveCommandInput {
  readonly command?: unknown;
  readonly args?: unknown;
  /** Becomes the child's `HOME`; see {@link buildEnvironment}. */
  readonly workingDirectory: string;
}

/** An inclusive numeric range a `--flag=<n>` value must land in. */
interface NumericRange {
  readonly min: number;
  readonly max: number;
}

interface SubcommandPolicy {
  /** Exact bare flags. No prefix matching: `--por` must not pass for `--porcelain`. */
  readonly flags: readonly string[];
  /** `--flag=<n>` forms, by flag name. Nothing here takes free text. */
  readonly numericFlags?: Readonly<Record<string, NumericRange>>;
  /** `git log -5`: the count shorthand, allowed only where it means a count. */
  readonly countShorthand?: NumericRange;
  /** How many bare operands the subcommand can mean. Zero forbids them. */
  readonly maxOperands: number;
}

interface CommandPolicy {
  readonly subcommands: Readonly<Record<string, SubcommandPolicy>>;
  /** Program-specific hardening added to the base environment. */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Repository configuration keys that name a program git will EXECUTE, forced
 * off. `GIT_CONFIG_KEY_*` is treated by git as command-line-level configuration,
 * which is what lets this happen in the environment instead of in the argv — so
 * the approval card keeps showing exactly the command the model asked for
 * rather than four defensive options the user would have to decode.
 */
const GIT_FORCED_CONFIG: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['diff.external', ''],
];

function gitEnvironment(): Record<string, string> {
  const env: Record<string, string> = {
    // The user's own ~/.gitconfig and /etc/gitconfig can both define aliases and
    // program-valued keys, and neither is read.
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    // Nothing is watching a prompt, and a command that waits for one is a
    // command that burns its whole timeout.
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    // A read-only command has no business taking the index lock.
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_COUNT: String(GIT_FORCED_CONFIG.length),
  };
  GIT_FORCED_CONFIG.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * The one program on the list, restricted to subcommands that only READ. Every
 * omission is deliberate: `push`/`fetch`/`clone`/`pull` reach the network,
 * `commit`/`checkout`/`reset`/`clean`/`gc`/`apply` change the working tree or
 * history, `config` rewrites the very file this module works to neutralise, and
 * `submodule`/`filter-branch`/`bisect` run arbitrary code by design.
 */
const GIT_POLICY: CommandPolicy = {
  env: gitEnvironment(),
  subcommands: {
    status: {
      flags: ['--short', '-s', '--branch', '-b', '--porcelain', '--long'],
      maxOperands: 0,
    },
    log: {
      flags: [
        '--oneline',
        '--graph',
        '--stat',
        '--shortstat',
        '--numstat',
        '--name-only',
        '--name-status',
        '--no-merges',
        '--merges',
        '--all',
        '--decorate',
        '--abbrev-commit',
        '--reverse',
        '--first-parent',
      ],
      numericFlags: { '--max-count': { min: 1, max: 1_000 }, '--skip': { min: 0, max: 100_000 } },
      countShorthand: { min: 1, max: 1_000 },
      maxOperands: 2,
    },
    diff: {
      flags: [
        '--stat',
        '--shortstat',
        '--numstat',
        '--name-only',
        '--name-status',
        '--cached',
        '--staged',
        '--no-color',
      ],
      numericFlags: { '--unified': { min: 0, max: 20 } },
      maxOperands: 2,
    },
    show: {
      flags: [
        '--stat',
        '--shortstat',
        '--numstat',
        '--name-only',
        '--name-status',
        '--oneline',
        '--no-patch',
        '-s',
        '--abbrev-commit',
      ],
      maxOperands: 1,
    },
    branch: {
      flags: [
        '--list',
        '-l',
        '--all',
        '-a',
        '--verbose',
        '-v',
        '--show-current',
        '--no-color',
        '--merged',
        '--no-merged',
      ],
      maxOperands: 0,
    },
  },
};

const COMMAND_POLICIES: Readonly<Record<string, CommandPolicy>> = { git: GIT_POLICY };

/** A program NAME: lowercase, no separator, no dot, no extension. */
const PROGRAM_NAME = /^[a-z][a-z0-9-]*$/u;

/**
 * C0 and DEL. A newline inside an argv element is legal at the OS level and has
 * no use here, and it is the shape of a payload trying to look like two lines.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the purpose.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/u;

/**
 * The characters that MEAN something to a shell. Nothing here is interpreted —
 * the runner uses an argv array and no shell exists to read them — so this is
 * not what stops the injection. It is refused anyway because an argument shaped
 * like shell syntax is evidence the model believes it has a shell, and a
 * refusal that says so is worth more than a silent literal pass-through; and
 * because an allowlist that accepts characters it has no use for is one policy
 * edit away from those characters mattering.
 */
const SHELL_OPERATORS = /[;&|`$<>\\'"]/u;

/** A revision: `HEAD~2`, `main..feature`, `refs/heads/main`, an abbreviated sha. */
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._@/^~-]*$/u;

const COUNT_SHORTHAND = /^-(\d{1,6})$/u;

const refuse = (reason: CommandRefusalReason): CommandResolution => ({ allowed: false, reason });

/**
 * Decide one call. Total: any input at all produces an allowed invocation or a
 * refusal reason, and never throws.
 *
 * This is the SINGLE resolution both the approval card and the runner read. It
 * is what keeps them from drifting: F-11 was a card authored from tool input
 * while the effect was decided from disk, so the sentence the user consented to
 * described something other than what happened. Here the sentence quotes
 * {@link ResolvedCommand.line} and the runner is handed
 * {@link ResolvedCommand.args} — the same resolution, so a policy that ever
 * injects an argument makes it appear on the card by construction.
 */
export function resolveCommand(input: ResolveCommandInput): CommandResolution {
  const command = input.command;
  if (typeof command !== 'string' || command.length === 0) return refuse('command_not_allowed');
  if (CONTROL_CHARACTERS.test(command) || SHELL_OPERATORS.test(command) || /\s/u.test(command)) {
    // A program name never holds a space or an operator; a command LINE does.
    return refuse('command_is_not_a_shell');
  }
  if (!PROGRAM_NAME.test(command)) return refuse('command_not_allowed');
  const policy = COMMAND_POLICIES[command];
  if (policy === undefined) return refuse('command_not_allowed');

  const rawArgs = input.args ?? [];
  if (!Array.isArray(rawArgs)) return refuse('command_arguments_not_allowed');
  if (rawArgs.length > MAX_COMMAND_ARGS) return refuse('command_arguments_not_allowed');
  const args: string[] = [];
  for (const value of rawArgs) {
    if (typeof value !== 'string') return refuse('command_arguments_not_allowed');
    if (CONTROL_CHARACTERS.test(value) || SHELL_OPERATORS.test(value)) {
      return refuse('command_is_not_a_shell');
    }
    if (value.length === 0 || value.length > MAX_COMMAND_ARG_CHARS) {
      return refuse('command_arguments_not_allowed');
    }
    args.push(value);
  }

  const invalid = validateArguments(policy, args);
  if (invalid !== null) return refuse(invalid);

  return {
    allowed: true,
    command: {
      command,
      args,
      line: [command, ...args].join(' '),
      env: buildEnvironment(policy, input.workingDirectory),
    },
  };
}

/**
 * The first argument must be an allowlisted subcommand, which is also what
 * refuses every leading global option in one rule: `-c` (arbitrary config, so
 * arbitrary code), `-C` (leave the approved working directory), `--git-dir`,
 * `--exec-path`. None of them is named anywhere — they simply are not
 * subcommands.
 */
function validateArguments(
  policy: CommandPolicy,
  args: readonly string[]
): CommandRefusalReason | null {
  const [subcommandName, ...rest] = args;
  if (subcommandName === undefined) return 'command_arguments_not_allowed';
  const subcommand = policy.subcommands[subcommandName];
  if (subcommand === undefined) return 'command_arguments_not_allowed';

  let operands = 0;
  for (const argument of rest) {
    if (argument.startsWith('-')) {
      if (!isAllowedFlag(subcommand, argument)) return 'command_arguments_not_allowed';
      continue;
    }
    operands += 1;
    if (operands > subcommand.maxOperands) return 'command_arguments_not_allowed';
    // A revision, never a path: filtering by path is what `fs.search` is for,
    // and a pathspec would put a second, relative, unresolved path inside a
    // call whose only grant-checked path is its working directory.
    if (!REVISION.test(argument)) return 'command_arguments_not_allowed';
    if (argument.includes('/..') || argument.includes('../')) {
      return 'command_arguments_not_allowed';
    }
  }
  return null;
}

function isAllowedFlag(subcommand: SubcommandPolicy, argument: string): boolean {
  if (subcommand.flags.includes(argument)) return true;
  const shorthand = COUNT_SHORTHAND.exec(argument);
  if (shorthand !== null && subcommand.countShorthand !== undefined) {
    return inRange(shorthand[1] ?? '', subcommand.countShorthand);
  }
  const separator = argument.indexOf('=');
  if (separator <= 0) return false;
  const range = subcommand.numericFlags?.[argument.slice(0, separator)];
  return range !== undefined && inRange(argument.slice(separator + 1), range);
}

function inRange(value: string, range: NumericRange): boolean {
  if (!/^\d{1,9}$/u.test(value)) return false;
  const parsed = Number.parseInt(value, 10);
  return parsed >= range.min && parsed <= range.max;
}

/**
 * The child's COMPLETE environment, built from nothing.
 *
 * `process.env` is never merged. The vault exists so credentials are not lying
 * around in plaintext, and handing a subprocess the parent's environment would
 * give it every credential a parent had already unsealed, along with the user's
 * `PATH`, their `HOME` and whatever their shell profile exported.
 *
 * `HOME` is the WORKING DIRECTORY, not the user's home. A program that looks for
 * a dotfile at startup finds nothing in `~/.ssh`, `~/.gitconfig` or `~/.netrc`;
 * the only place it can find one is a folder the user already granted. No shell
 * profile is sourced, because no shell runs.
 */
function buildEnvironment(
  policy: CommandPolicy,
  workingDirectory: string
): Readonly<Record<string, string>> {
  return Object.freeze({
    PATH: TRUSTED_PATH_DIRECTORIES.join(':'),
    HOME: workingDirectory,
    ...policy.env,
  });
}
