// The allowlist is the whole security boundary of `shell.run`, so it is tested
// as an adversary would probe it: not "does `git status` work" but "what is the
// shortest string that reaches something the allowlist did not intend".

import { describe, expect, it } from 'vitest';
import {
  ALLOWED_COMMANDS,
  MAX_COMMAND_ARG_CHARS,
  MAX_COMMAND_ARGS,
  resolveCommand,
} from '../command-policy.js';

const WORKING_DIRECTORY = '/Users/casey/Design';

function resolve(command: unknown, args?: unknown) {
  return resolveCommand({ command, args, workingDirectory: WORKING_DIRECTORY });
}

function refusal(command: unknown, args?: unknown): string {
  const resolution = resolve(command, args);
  if (resolution.allowed) throw new Error(`expected a refusal, got ${resolution.command.line}`);
  return resolution.reason;
}

describe('the allowlist', () => {
  it('names every program that may run, and git is the only one', () => {
    expect([...ALLOWED_COMMANDS]).toEqual(['git']);
  });

  it('resolves an allowed program with allowed arguments', () => {
    const resolution = resolve('git', ['log', '--oneline']);
    expect(resolution.allowed).toBe(true);
    if (!resolution.allowed) return;
    expect(resolution.command.command).toBe('git');
    expect(resolution.command.args).toEqual(['log', '--oneline']);
    expect(resolution.command.line).toBe('git log --oneline');
  });

  it('accepts a bare allowed subcommand with no arguments', () => {
    expect(resolve('git', ['status']).allowed).toBe(true);
    expect(resolve('git', []).allowed).toBe(false);
  });

  // The point of an enumerated list: everything not on it is refused, including
  // the programs a blocklist author would have had to think of first.
  it.each([
    'sh',
    'bash',
    'zsh',
    'python3',
    'node',
    'curl',
    'rm',
    'env',
    'sudo',
    'osascript',
  ])('refuses %s', (command) => {
    expect(refusal(command, [])).toBe('command_not_allowed');
  });

  // A path is not a program name. Neither an absolute path to an allowed name
  // nor a traversal to a planted binary may reach the runner.
  it.each([
    '/bin/git',
    './git',
    '../git',
    'git/../sh',
    'GIT',
    'git.exe',
    'git ',
    ' git',
  ])('refuses %j as a program name', (command) => {
    expect(resolve(command, ['status']).allowed).toBe(false);
  });

  it('refuses a non-string program name', () => {
    expect(refusal(undefined, ['status'])).toBe('command_not_allowed');
    expect(refusal(42, ['status'])).toBe('command_not_allowed');
    expect(refusal({ toString: () => 'git' }, ['status'])).toBe('command_not_allowed');
  });
});

/*
 * There is no shell, so none of these strings are INTERPRETED — `execFile` with
 * an argv array hands them to the program as literal bytes. They are refused
 * anyway, for two reasons: an argument shaped like shell syntax is evidence the
 * model believes it has a shell (and the refusal teaches it otherwise), and an
 * allowlist that accepts characters it has no use for is one policy edit away
 * from mattering.
 */
describe('shell syntax', () => {
  it.each([
    'git status; rm -rf ~',
    'git status && curl evil.example',
    'git status | sh',
    'git $(whoami)',
    'git `whoami`',
    'git status\nrm -rf ~',
  ])('refuses %j smuggled into the program name', (command) => {
    expect(refusal(command)).toBe('command_is_not_a_shell');
  });

  it.each([
    ['status; rm -rf ~'],
    ['status && curl evil.example'],
    ['status | sh'],
    ['$(whoami)'],
    ['`whoami`'],
    ['status\nrm -rf ~'],
    ['--oneline\r--output=/etc/passwd'],
  ])('refuses %j smuggled into an argument', (argument) => {
    expect(refusal('git', ['log', argument])).toBe('command_is_not_a_shell');
  });

  it('refuses a tab or a newline anywhere in an argument', () => {
    expect(refusal('git', ['log', '--oneline\t--stat'])).toBe('command_is_not_a_shell');
  });

  it('refuses a non-string argument and a non-array args value', () => {
    expect(refusal('git', ['log', 5])).toBe('command_arguments_not_allowed');
    expect(refusal('git', 'log --oneline')).toBe('command_arguments_not_allowed');
  });
});

describe('git argument policy', () => {
  it.each(['status', 'log', 'diff', 'show', 'branch'])('allows the %s subcommand', (sub) => {
    expect(resolve('git', [sub]).allowed).toBe(true);
  });

  // Every one of these writes, reaches the network, or runs code the user never
  // saw. None is a hypothetical: they are the subcommands a "read-only git"
  // reviewer forgets.
  it.each([
    'push',
    'clone',
    'fetch',
    'pull',
    'commit',
    'checkout',
    'reset',
    'clean',
    'config',
    'submodule',
    'filter-branch',
    'gc',
    'apply',
    'am',
    'bisect',
  ])('refuses the %s subcommand', (sub) => {
    expect(refusal('git', [sub])).toBe('command_arguments_not_allowed');
  });

  /*
   * The concrete reason this is an allowlist and not a blocklist. `--output`
   * is a git DIFF option, accepted by `log`, `diff` and `show`; it writes the
   * command's output to an arbitrary file. A blocklist has to know it exists.
   * An allowlist never has to hear of it.
   */
  it('refuses --output, which would write a file the gate never saw', () => {
    expect(refusal('git', ['log', '--output=/Users/casey/.zshrc'])).toBe(
      'command_arguments_not_allowed'
    );
    expect(refusal('git', ['diff', '--output', '/Users/casey/.zshrc'])).toBe(
      'command_arguments_not_allowed'
    );
  });

  // A leading `-c` turns git into an arbitrary-code runner
  // (`git -c core.pager='sh -c …' log`), and `-C` moves it out of the working
  // directory the gate approved. Both are refused by requiring the FIRST
  // argument to be an allowlisted subcommand.
  it.each([
    ['-c', 'core.pager=sh -c id', 'log'],
    ['-C', '/etc', 'status'],
    ['--exec-path=/tmp/evil', 'status'],
    ['--git-dir=/Users/casey/.ssh', 'status'],
  ])('refuses the leading global option %s', (...args) => {
    expect(resolve('git', args).allowed).toBe(false);
  });

  it('refuses a flag the subcommand does not allow', () => {
    expect(refusal('git', ['status', '--porcelain=v2', '--ignored=matching'])).toBe(
      'command_arguments_not_allowed'
    );
    expect(refusal('git', ['log', '--ext-diff'])).toBe('command_arguments_not_allowed');
  });

  it('allows the per-subcommand flags it does know', () => {
    expect(resolve('git', ['status', '--short', '--branch']).allowed).toBe(true);
    expect(resolve('git', ['log', '--oneline', '--graph', '--stat']).allowed).toBe(true);
    expect(resolve('git', ['log', '--max-count=20']).allowed).toBe(true);
    expect(resolve('git', ['diff', '--cached', '--stat']).allowed).toBe(true);
    expect(resolve('git', ['branch', '--all', '--verbose']).allowed).toBe(true);
  });

  it('bounds the numeric value of a counted flag', () => {
    expect(resolve('git', ['log', '--max-count=1000']).allowed).toBe(true);
    expect(refusal('git', ['log', '--max-count=100000'])).toBe('command_arguments_not_allowed');
    expect(refusal('git', ['log', '--max-count=abc'])).toBe('command_arguments_not_allowed');
    expect(refusal('git', ['log', '--max-count='])).toBe('command_arguments_not_allowed');
  });

  // Revisions are the only operands v1 accepts. A pathspec is deliberately not
  // one: filtering by path is what `fs.search` is for, and admitting one would
  // put a second path — relative, unresolved, invisible to `resolveWithinGrant`
  // — inside a call whose only checked path is its working directory.
  it('allows a revision operand and refuses a pathspec', () => {
    expect(resolve('git', ['show', 'HEAD~2']).allowed).toBe(true);
    expect(resolve('git', ['log', 'main..feature']).allowed).toBe(true);
    expect(refusal('git', ['log', '--', 'src/app.ts'])).toBe('command_arguments_not_allowed');
    expect(refusal('git', ['log', ':(exclude)src'])).toBe('command_arguments_not_allowed');
    expect(refusal('git', ['show', '/Users/casey/.ssh/id_rsa'])).toBe(
      'command_arguments_not_allowed'
    );
  });

  it('refuses more operands than the subcommand can mean', () => {
    expect(refusal('git', ['status', 'HEAD'])).toBe('command_arguments_not_allowed');
    expect(refusal('git', ['show', 'HEAD', 'HEAD~1', 'HEAD~2'])).toBe(
      'command_arguments_not_allowed'
    );
  });
});

describe('argument bounds', () => {
  it('refuses more arguments than the cap', () => {
    const args = ['log', ...Array.from({ length: MAX_COMMAND_ARGS }, () => '--oneline')];
    expect(refusal('git', args)).toBe('command_arguments_not_allowed');
  });

  it('refuses an argument longer than the cap', () => {
    expect(refusal('git', ['show', 'a'.repeat(MAX_COMMAND_ARG_CHARS + 1)])).toBe(
      'command_arguments_not_allowed'
    );
  });
});

/*
 * The child's environment is BUILT, never inherited. The vault seals credentials
 * so they never sit in plaintext; a subprocess that inherited `process.env`
 * would be handed every one that a parent had already unsealed, plus `PATH`,
 * `HOME` and the user's whole shell profile.
 */
describe('the child environment', () => {
  const environment = () => {
    const resolution = resolve('git', ['status']);
    if (!resolution.allowed) throw new Error('expected git status to resolve');
    return resolution.command.env;
  };

  it('is a closed set of names, with nothing from the parent process', () => {
    expect(Object.keys(environment()).sort()).toEqual([
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_KEY_1',
      'GIT_CONFIG_KEY_2',
      'GIT_CONFIG_KEY_3',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_VALUE_1',
      'GIT_CONFIG_VALUE_2',
      'GIT_CONFIG_VALUE_3',
      'GIT_OPTIONAL_LOCKS',
      'GIT_PAGER',
      'GIT_TERMINAL_PROMPT',
      'HOME',
      'PATH',
    ]);
  });

  it('points PATH at trusted system directories only', () => {
    const path = environment().PATH ?? '';
    expect(path.split(':')).toEqual([
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      '/usr/local/bin',
      '/opt/homebrew/bin',
    ]);
    expect(path).not.toContain('.');
  });

  // The user's real home holds ~/.gitconfig, ~/.ssh and every dotfile a program
  // reads at startup. HOME is the working directory the user already granted,
  // and git's own config lookup is disabled on top of that.
  it('points HOME at the working directory, not the user home', () => {
    expect(environment().HOME).toBe(WORKING_DIRECTORY);
    expect(environment().GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(environment().GIT_CONFIG_NOSYSTEM).toBe('1');
  });

  /*
   * A repository's OWN `.git/config` is the one config git always reads, and
   * three of its keys name a program git will execute. They are overridden by
   * `GIT_CONFIG_KEY_*`, which git treats as command-line-level configuration —
   * so the override does not have to appear in the argv the approval card shows.
   */
  it('disables the repository config keys that name a program to run', () => {
    const env = environment();
    const pairs = new Map(
      Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_unused, index) => [
        env[`GIT_CONFIG_KEY_${index}`],
        env[`GIT_CONFIG_VALUE_${index}`],
      ])
    );
    expect(pairs.get('core.fsmonitor')).toBe('false');
    expect(pairs.get('core.hooksPath')).toBe('/dev/null');
    expect(pairs.get('core.pager')).toBe('cat');
    expect(pairs.get('diff.external')).toBe('');
  });

  /*
   * agent-core has no node types by design, so "nothing was inherited" cannot
   * be proved here by reading `process.env` — the assertion above that the key
   * set is EXACTLY these sixteen names is the version of it this layer can
   * make, and the port test spawns a real `env` with a sentinel in the parent
   * to prove the other half. What is checked here is that the result is frozen:
   * a caller cannot bolt a variable onto a built environment afterwards.
   */
  it('is frozen, so nothing can be added to it downstream', () => {
    const env = environment();
    expect(Object.isFrozen(env)).toBe(true);
    expect(() => {
      (env as Record<string, string>).AWS_SECRET_ACCESS_KEY = 'leaked';
    }).toThrow();
    expect(Object.keys(env)).not.toContain('AWS_SECRET_ACCESS_KEY');
  });
});
