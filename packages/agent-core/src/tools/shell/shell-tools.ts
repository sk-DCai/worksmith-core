import type { ExecutionAbortOptions } from '../execution-control.js';
// `shell.run` — the sixth tool, and the first one whose reach the folder-grant
// model cannot describe.
//
// WHAT THE GRANT MODEL CAN AND CANNOT PROMISE HERE. `resolveWithinGrant` is a
// path check. It canonicalizes a string, refuses traversal, and refuses a
// symlink escape even when the link was planted after the grant — and every one
// of those guarantees is about a PATH. A command has exactly one path, its
// working directory, and that is the only thing this tool can hand the grant
// boundary. Nothing checks where the program goes afterwards, because there is
// nothing to check: `curl`, `rm -rf ~`, a write to `/etc` and a `cd /` are not
// path arguments the gate can resolve. They are things a running process does.
//
// So the containment does not come from the grant. It comes from three places
// the grant has nothing to do with:
//
//   1. the ALLOWLIST (command-policy.ts) — an enumerated program, enumerated
//      subcommands, enumerated flags, refusing everything else;
//   2. NO SHELL — an argv array through `execFile`, so no string is ever parsed
//      by anything that could turn one argument into two commands;
//   3. a BUILT ENVIRONMENT — nothing inherited, so a subprocess is handed no
//      credential the vault has unsealed and no dotfile from the user's home.
//
// The grant contributes the fourth: the process starts inside a folder the user
// chose. That is a real bound and a narrow one, and this header says so plainly
// rather than letting the presence of `resolveWithinGrant` imply more.

import { createSafeToolError } from '@worksmith/protocol';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import type { FileWorkspacePort, FolderGrantsSource } from '../fs/file-workspace-port.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import {
  ALLOWED_COMMANDS,
  MAX_COMMAND_ARG_CHARS,
  MAX_COMMAND_ARGS,
  MAX_COMMAND_OUTPUT_CHARS,
  resolveCommand,
  SHELL_COMMAND_TIMEOUT_MS,
} from './command-policy.js';
import type { CommandRunnerPort, CommandRunOutcome } from './command-runner-port.js';
import { SHELL_RUN_PERMISSION_KEY, SHELL_RUN_TOOL_NAME } from './permission-keys.js';
import { summarizeShellRun } from './summaries.js';

const MAX_PATH_LENGTH = 4_096;

/**
 * `path`, not `workingDirectory`.
 *
 * Three separate pieces of the gate read `input.path` and nothing else: the
 * target extraction that decides what the permission rule is matched against,
 * the disk probe, and the folder-grant preflight that refuses an out-of-grant
 * call before any effect is reserved. A tool that named its target anything
 * else would slip past all three at once — the same reason `fs.list` and
 * `fs.search` kept the name for a folder rather than a file.
 *
 * `command` and `args` are separate fields, and `args` is an ARRAY, because
 * that is the shape a shell-free execution takes. A single command STRING would
 * have to be split by something, and the something is either a shell (which
 * re-opens every injection path) or a parser of our own pretending to be one.
 */
const shellRunInputSchema = z
  .object({
    path: z.string().min(1).max(MAX_PATH_LENGTH),
    command: z.string().min(1).max(MAX_COMMAND_ARG_CHARS),
    args: z.array(z.string().min(1).max(MAX_COMMAND_ARG_CHARS)).max(MAX_COMMAND_ARGS).optional(),
  })
  .strict();

type ShellRunInput = z.infer<typeof shellRunInputSchema>;

/**
 * Runtime-only context threaded into {@link buildShellTools}. The folder grants
 * are set by trusted admission (model-never-sets); `runner` is the desktop
 * process boundary and `workspace` supplies only `resolveWithinGrant` — the one
 * thing this tool asks the filesystem.
 */
export interface ShellToolContext {
  readonly runner: CommandRunnerPort;
  readonly workspace: Pick<FileWorkspacePort, 'resolveWithinGrant'>;
  readonly grants: FolderGrantsSource;
  /** Absolute home directory used to shorten paths to `~/…` in summaries. */
  readonly homeDir?: string;
}

const OUT_OF_GRANT = { ok: false as const, error: createSafeToolError('out_of_grant') };

/**
 * The model-facing description. It states the two things a model will otherwise
 * assume wrongly — that a shell is reading the text, and that any program will
 * run — because a refusal it could have avoided costs a whole turn.
 */
const SHELL_RUN_DESCRIPTION = `Run one program inside a folder the agent has been granted access to, and read what it printed. Only these programs may run: ${ALLOWED_COMMANDS.join(', ')}. There is NO shell: give the program name in \`command\` on its own and every argument as a separate item in \`args\`, because pipes, quotes, variables, wildcards and chained commands are not interpreted. Provide an absolute path to the folder the program should start in.`;

export function buildShellTools(ctx: ShellToolContext): ToolSet {
  // A folder revoked mid-run must stop the very next call, so nothing here may
  // snapshot the grants (E2E finding F-13).
  const grantsNow = () => (typeof ctx.grants === 'function' ? ctx.grants() : ctx.grants);

  const shellRunTool = tool({
    description: SHELL_RUN_DESCRIPTION,
    inputSchema: shellRunInputSchema,
    async execute(input: ShellRunInput, control: ExecutionAbortOptions = {}) {
      // The allowlist is checked BEFORE the grant on purpose: it reads no disk,
      // discloses nothing, and a call that can never run should not cost a
      // filesystem probe. The gate short-circuits the same case before the card.
      const resolution = resolveCommand({
        command: input.command,
        args: input.args,
        workingDirectory: input.path,
      });
      if (!resolution.allowed) {
        return {
          ok: false as const,
          error: createSafeToolError(resolution.reason),
          // Named here rather than inside the catalog message: the protocol's
          // messages are compile-time constants and must not go stale when a
          // program is added to or removed from the list.
          allowedCommands: [...ALLOWED_COMMANDS],
        };
      }

      const resolved = await ctx.workspace.resolveWithinGrant(input.path, grantsNow());
      if (resolved === null) return OUT_OF_GRANT;

      const outcome = await ctx.runner.run({
        ...(control.abortSignal ? { abortSignal: control.abortSignal } : {}),
        binary: resolution.command.command,
        args: resolution.command.args,
        workingDirectory: resolved,
        env: resolution.command.env,
        timeoutMs: SHELL_COMMAND_TIMEOUT_MS,
        maxOutputChars: MAX_COMMAND_OUTPUT_CHARS,
      });
      if (!outcome.ok) {
        return { ok: false as const, error: outcome.error, command: resolution.command.line };
      }

      return commandResult(input.path, resolution.command.line, outcome.value);
    },
  });

  return {
    [SHELL_RUN_TOOL_NAME]: attachGatedToolMetadata(shellRunTool, {
      permissionKey: SHELL_RUN_PERMISSION_KEY,
      // Not derived from the program. What the user consents to is a process
      // starting on their computer, which the folder grant does not bound.
      riskProfile: 'high',
      // Takes no FsTargetFacts: unlike a write, this wording cannot be made
      // untrue by disk state (F-11) — the command is the command whatever is in
      // the folder — so the gate has nothing here it needs to probe.
      summarize: (toolInput) => summarizeShellRun(toolInput, ctx.homeDir),
    }),
  };
}

/**
 * Shape the outcome for the model.
 *
 * `stdout` and `stderr`, deliberately NOT `contents`, `body`, `data` or `raw`:
 * those four are blanked to `[REDACTED]` by the public sanitizer pass inside a
 * replay payload, so a field named for the obvious thing would survive every
 * durable-pass test and still render blank in the transcript the user reads.
 *
 * A non-zero exit is `ok: false` and STILL carries the output. The command ran
 * and reported failure — a different thing from a timeout, a refusal or a
 * missing program (F-03) — and the reason it failed is almost always in the
 * output, so withholding that alongside the error would leave the model with
 * nothing to act on.
 */
function commandResult(path: string, line: string, outcome: CommandRunOutcome) {
  const notice = buildNotice(outcome);
  const base = {
    path,
    command: line,
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    ...(outcome.stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(outcome.stderrTruncated ? { stderrTruncated: true } : {}),
    ...(notice === null ? {} : { notice }),
  };
  if (outcome.cancelled) {
    return { ok: false as const, error: createSafeToolError('command_cancelled'), ...base };
  }
  if (outcome.timedOut) {
    return { ok: false as const, error: createSafeToolError('command_timed_out'), ...base };
  }
  if (outcome.exitCode !== 0) {
    return { ok: false as const, error: createSafeToolError('command_failed'), ...base };
  }
  return { ok: true as const, ...base };
}

/**
 * Everything a bound removed, as one sentence for the model reading prose — the
 * flags and counts say the same thing to anything reading the shape. Null when
 * the run was clean and complete, because a notice that is always there is a
 * notice nobody reads.
 */
function buildNotice(outcome: CommandRunOutcome): string | null {
  const clauses: string[] = [];
  if (outcome.timedOut) {
    clauses.push(
      `The command was stopped after ${Math.round(SHELL_COMMAND_TIMEOUT_MS / 1_000)} seconds; anything below is what it had printed by then.`
    );
  }
  if (outcome.stdoutTruncated) {
    clauses.push(
      `Showing the first ${outcome.stdout.length} of ${outcome.stdoutChars} characters the command printed; narrow the command to see the rest.`
    );
  }
  if (outcome.stderrTruncated) {
    clauses.push(
      `Showing the first ${outcome.stderr.length} of ${outcome.stderrChars} characters of the command's error output.`
    );
  }
  return clauses.length === 0 ? null : clauses.join(' ');
}
