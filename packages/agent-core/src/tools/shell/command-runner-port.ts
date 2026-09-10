// The narrow process boundary `shell.run` depends on. agent-core stays
// node:child_process-free for the same reason it stays node:fs-free: this
// module is TYPES ONLY, and the desktop composition injects the concrete runner
// (apps/desktop/src/agent/command-runner.ts).
//
// The split is where the security properties live. The PORT knows how to start
// a process without a shell, bound it, and kill it; it makes no decision about
// WHICH process. The TOOL owns the allowlist and builds the environment, and
// hands the port a fully-decided request. Neither half can widen the other: the
// port cannot invent a program, and the tool cannot spawn one.

import type { SafeToolError } from '@worksmith/protocol';
import type { Result } from '../../shared/result.js';
import type { ExecutionAbortOptions } from '../execution-control.js';

/** A fully-decided execution. Nothing here is parsed again downstream. */
export interface CommandRunRequest extends ExecutionAbortOptions {
  /**
   * The program NAME, already checked against the allowlist. Never a path: the
   * runner resolves it against {@link CommandRunRequest.env}'s `PATH` and
   * refuses anything containing a separator, so neither `/bin/sh` nor a
   * traversal to a planted binary can arrive here as a name.
   */
  readonly binary: string;
  /**
   * The argv after the program name, passed to the process verbatim. There is
   * no shell, so no element of this array is interpreted by anything but the
   * program itself.
   */
  readonly args: readonly string[];
  /** Canonical absolute directory, already resolved inside a folder grant. */
  readonly workingDirectory: string;
  /**
   * The child's COMPLETE environment. Implementations MUST use exactly this and
   * MUST NOT merge `process.env`: the vault seals credentials so they never sit
   * in plaintext, and an inherited environment would hand a subprocess every
   * one a parent had already unsealed, plus the user's `HOME`, `PATH` and shell
   * profile.
   */
  readonly env: Readonly<Record<string, string>>;
  /** Wall-clock bound. The process and everything it started are killed at it. */
  readonly timeoutMs: number;
  /** Characters KEPT per stream; the total produced is still counted. */
  readonly maxOutputChars: number;
}

/** What a finished (or killed) process left behind. */
export interface CommandRunOutcome {
  readonly cancelled?: boolean;
  /** Null when the process was killed rather than exiting on its own. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** At most `maxOutputChars`. */
  readonly stdout: string;
  readonly stderr: string;
  /** Characters PRODUCED, which is what lets the caller disclose what it cut. */
  readonly stdoutChars: number;
  readonly stderrChars: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** True when the wall-clock bound, not the program, ended the run. */
  readonly timedOut: boolean;
}

/**
 * The process boundary injected into `shell.run`.
 *
 * Implementations MUST: start the program with an argv array and NO shell;
 * check the working directory before spawning, so a missing folder and a
 * missing program stay distinguishable (F-03); close the child's stdin; put the
 * child in its own process group and kill the GROUP at the timeout, so a
 * background grandchild does not outlive the run.
 *
 * A non-zero exit is an OUTCOME, not an error: the program ran and said
 * something, and both halves belong to the caller. The `err` channel is for the
 * run never happening at all.
 */
export interface CommandRunnerPort {
  run(request: CommandRunRequest): Promise<Result<CommandRunOutcome, SafeToolError>>;
}
