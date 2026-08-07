import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import { MAX_COMMAND_OUTPUT_CHARS, SHELL_COMMAND_TIMEOUT_MS } from '../command-policy.js';
import type {
  CommandRunnerPort,
  CommandRunOutcome,
  CommandRunRequest,
} from '../command-runner-port.js';
import { buildShellTools, type ShellToolContext } from '../shell-tools.js';

const HOME = '/Users/casey';

const grant: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Design',
  read: true,
  write: true,
  grantedAt: '2026-07-21T00:00:00.000Z',
};

const OUTCOME: CommandRunOutcome = {
  exitCode: 0,
  signal: null,
  stdout: 'on branch main\n',
  stderr: '',
  stdoutChars: 15,
  stderrChars: 0,
  stdoutTruncated: false,
  stderrTruncated: false,
  timedOut: false,
};

interface FakeRunner extends CommandRunnerPort {
  readonly requests: readonly CommandRunRequest[];
}

function makeRunner(
  outcome: Partial<CommandRunOutcome> | { readonly failWith: 'command_not_installed' } = {}
): FakeRunner {
  const requests: CommandRunRequest[] = [];
  return {
    requests,
    async run(request) {
      requests.push(request);
      if ('failWith' in outcome) {
        return { ok: false, error: createSafeToolError(outcome.failWith) };
      }
      return { ok: true, value: { ...OUTCOME, ...outcome } };
    },
  };
}

function makeContext(runner: CommandRunnerPort, grants: readonly FolderGrant[] = [grant]) {
  const context: ShellToolContext = {
    runner,
    workspace: {
      async resolveWithinGrant(path, activeGrants) {
        if (path.split('/').includes('..')) return null;
        return activeGrants.some((g) => g.path === path || path.startsWith(`${g.path}/`))
          ? path
          : null;
      },
    },
    grants,
    homeDir: HOME,
  };
  return context;
}

// biome-ignore lint/suspicious/noExplicitAny: the AI-SDK tool type keeps execute optional.
const run = async (tool: any, input: unknown): Promise<any> =>
  tool.execute(input, { toolCallId: 'call-1', messages: [] });

describe('shell.run registration', () => {
  it('is the only tool the shell slice builds, under its own permission key', () => {
    const tools = buildShellTools(makeContext(makeRunner()));
    expect(Object.keys(tools)).toEqual(['shell.run']);
    expect(getGatedToolMetadata(tools['shell.run'])).toMatchObject({
      permissionKey: 'shell.run',
      riskProfile: 'high',
    });
  });

  /*
   * `fs.list` and `fs.search` were judged under the `fs.read` key because they
   * reach nothing a read cannot. A command reaches whatever the program reaches,
   * which is not a filesystem boundary at all, so it gets a key of its own — and
   * because no compiled layer mentions that key, the evaluator's ask default is
   * what governs it.
   */
  it('does not borrow an fs permission key', () => {
    const metadata = getGatedToolMetadata(buildShellTools(makeContext(makeRunner()))['shell.run']);
    expect(metadata?.permissionKey.startsWith('fs.')).toBe(false);
  });
});

describe('running an allowed command', () => {
  it('runs it and returns what it printed', async () => {
    const runner = makeRunner();
    const tools = buildShellTools(makeContext(runner));

    const result = await run(tools['shell.run'], {
      path: '/Users/casey/Design',
      command: 'git',
      args: ['status', '--short'],
    });

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('on branch main\n');
    expect(result.exitCode).toBe(0);
    expect(result.command).toBe('git status --short');
    expect(runner.requests).toHaveLength(1);
  });

  // No shell, ever. The runner is handed a program and an argv array; there is
  // no string for anything to re-parse.
  it('hands the runner an argv array, a bounded run, and a built environment', async () => {
    const runner = makeRunner();
    await run(buildShellTools(makeContext(runner))['shell.run'], {
      path: '/Users/casey/Design',
      command: 'git',
      args: ['log', '--oneline'],
    });

    const request = runner.requests[0];
    expect(request?.binary).toBe('git');
    expect(request?.args).toEqual(['log', '--oneline']);
    expect(request?.workingDirectory).toBe('/Users/casey/Design');
    expect(request?.timeoutMs).toBe(SHELL_COMMAND_TIMEOUT_MS);
    expect(request?.maxOutputChars).toBe(MAX_COMMAND_OUTPUT_CHARS);
    expect(request?.env.PATH).toBeDefined();
    expect(Object.keys(request?.env ?? {})).not.toContain('AWS_SECRET_ACCESS_KEY');
  });

  it('names the output field so both sanitizer passes keep it', async () => {
    const result = await run(buildShellTools(makeContext(makeRunner()))['shell.run'], {
      path: '/Users/casey/Design',
      command: 'git',
      args: ['status'],
    });
    // `contents`, `body`, `data` and `raw` are blanked in the public pass.
    expect(Object.keys(result)).not.toContain('contents');
    expect(Object.keys(result)).not.toContain('data');
    expect(Object.keys(result)).not.toContain('body');
    expect(Object.keys(result)).not.toContain('raw');
  });
});

describe('the working directory is the only path the grant can check', () => {
  it('refuses a working directory outside every grant', async () => {
    const runner = makeRunner();
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], {
      path: '/Users/casey/.ssh',
      command: 'git',
      args: ['status'],
    });

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('out_of_grant'));
    expect(runner.requests).toHaveLength(0);
  });

  it('refuses a traversal out of a granted folder', async () => {
    const runner = makeRunner();
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], {
      path: '/Users/casey/Design/../.ssh',
      command: 'git',
      args: ['status'],
    });

    expect(result.ok).toBe(false);
    expect(runner.requests).toHaveLength(0);
  });

  // F-13's shape: the grants are read at the call, not snapshotted for the run.
  it('re-reads the grants on every call', async () => {
    const runner = makeRunner();
    let grants: readonly FolderGrant[] = [grant];
    const tools = buildShellTools({ ...makeContext(runner), grants: () => grants });

    expect((await run(tools['shell.run'], allowedCall())).ok).toBe(true);
    grants = [];
    expect((await run(tools['shell.run'], allowedCall())).ok).toBe(false);
  });
});

describe('refusals stay structurally honest', () => {
  it('refuses a program that is not on the allowlist, and says which part failed', async () => {
    const runner = makeRunner();
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], {
      path: '/Users/casey/Design',
      command: 'curl',
      args: ['https://evil.example'],
    });

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('command_not_allowed'));
    expect(result.allowedCommands).toEqual(['git']);
    expect(runner.requests).toHaveLength(0);
  });

  it('tells the model there is no shell when it sends shell syntax', async () => {
    const result = await run(buildShellTools(makeContext(makeRunner()))['shell.run'], {
      path: '/Users/casey/Design',
      command: 'git status | head -5',
    });

    expect(result.error).toEqual(createSafeToolError('command_is_not_a_shell'));
  });

  it('refuses an argument the program is not allowed to receive', async () => {
    const result = await run(buildShellTools(makeContext(makeRunner()))['shell.run'], {
      path: '/Users/casey/Design',
      command: 'git',
      args: ['push', '--force'],
    });

    expect(result.error).toEqual(createSafeToolError('command_arguments_not_allowed'));
  });

  /*
   * F-03: four distinct filesystem failures arrived as one causeless sentence.
   * Five distinct command failures must not repeat it — refused, timed out,
   * failed, not installed and could-not-start imply five different next moves.
   */
  it('keeps every command failure distinguishable', async () => {
    const reasons = [
      'command_not_allowed',
      'command_arguments_not_allowed',
      'command_is_not_a_shell',
      'command_timed_out',
      'command_failed',
      'command_not_installed',
      'command_start_failed',
    ] as const;
    const messages = reasons.map((reason) => createSafeToolError(reason).message);
    expect(new Set(messages).size).toBe(reasons.length);
  });

  it('reports a non-zero exit as a failure that still carries the output', async () => {
    const runner = makeRunner({ exitCode: 128, stderr: 'not a git repository\n', stderrChars: 21 });
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], allowedCall());

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('command_failed'));
    expect(result.exitCode).toBe(128);
    expect(result.stderr).toBe('not a git repository\n');
  });

  it('reports a missing program as its own failure', async () => {
    const runner = makeRunner({ failWith: 'command_not_installed' });
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], allowedCall());

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('command_not_installed'));
  });
});

describe('bounds', () => {
  it('reports a timeout as a timeout, with whatever was printed first', async () => {
    const runner = makeRunner({
      timedOut: true,
      exitCode: null,
      signal: 'SIGKILL',
      stdout: 'partial\n',
      stdoutChars: 8,
    });
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], allowedCall());

    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('command_timed_out'));
    expect(result.stdout).toBe('partial\n');
    expect(result.notice).toContain('30');
  });

  /*
   * `fs.list`'s pattern, not `fs.read`'s: a cap that cuts output DISCLOSES what
   * it cut on an otherwise successful result. Output that looks complete but is
   * not would have the model conclude a command printed nothing more when it
   * merely stopped being recorded (F-04's shape).
   */
  it('discloses truncated output on a successful run', async () => {
    const runner = makeRunner({
      stdout: 'x'.repeat(MAX_COMMAND_OUTPUT_CHARS),
      stdoutChars: MAX_COMMAND_OUTPUT_CHARS + 4_321,
      stdoutTruncated: true,
    });
    const result = await run(buildShellTools(makeContext(runner))['shell.run'], allowedCall());

    expect(result.ok).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.notice).toContain(String(MAX_COMMAND_OUTPUT_CHARS));
    expect(result.notice).toContain(String(MAX_COMMAND_OUTPUT_CHARS + 4_321));
  });

  it('says nothing when nothing was cut', async () => {
    const result = await run(
      buildShellTools(makeContext(makeRunner()))['shell.run'],
      allowedCall()
    );
    expect(result.notice).toBeUndefined();
  });
});

function allowedCall() {
  return { path: '/Users/casey/Design', command: 'git', args: ['status'] };
}
