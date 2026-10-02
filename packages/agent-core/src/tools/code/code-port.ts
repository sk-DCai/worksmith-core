import type { OutputRegistrationReceipt } from '../../outputs/index.js';
import type { ExecutionAbortOptions } from '../execution-control.js';

/** Trusted adapters use this fixed discriminator; raw exception text never reaches tools. */
export class CodeOutcomeUnknownError extends Error {
  constructor() {
    super('Code publication outcome is unconfirmed');
    this.name = 'CodeOutcomeUnknownError';
  }
}

/**
 * Why a first-use install failed, when the installer's bounded signals say
 * (TOOL-ERRORS-2): a download that kept failing, a full disk, or a folder it
 * could not write. It decides what the model is told to try next.
 */
export type ToolchainInstallFailure = 'network' | 'no_space' | 'file';

/** Fixed trusted refusal codes; never carry arbitrary adapter exception text. */
export class CodeRunRefusedError extends Error {
  constructor(
    readonly reason:
      | 'runner_unavailable'
      | 'tree_unconfirmed'
      | 'inputs_revoked'
      | 'not_a_scratch_file'
      | 'too_many_files'
      | 'publication_not_applied'
      // A granted file is another name (a hard link) for a protected file, or a
      // folder holds too many files to check: the job does not start (L3-2, C3 CX-039).
      | 'protected_input'
      // That check ran out of time (a busy disk, say): nothing ran, and the same
      // folder may pass on the next try.
      | 'protected_check_timed_out'
      // The first-use Python and Node installation failed; nothing ran (L3-5).
      | 'toolchain_unavailable'
      // A usable folder contains protected files (the home folder, app data): C3 §1.
      | 'grant_too_broad'
      // code.publish of a scratch file no finished code.run in this job wrote, or
      // whose bytes changed since (CL-470): nothing was published.
      | 'not_from_finished_run'
      // code.publish's target is not a file in a folder this agent can edit, or
      // it sits in a Worksmith folder: nothing was admitted or written (CL-470).
      | 'target_unavailable'
      // A versioned publish found a file at the target that code.publish did not
      // put there (one written with fs.write, say), or bytes that changed under
      // it; the check runs before any write, so nothing was published (CL-470).
      | 'target_conflict'
      /** The run has no C1 episode: another job in the task is live (CL-291). */
      | 'publication_waits_for_job'
      // code.publish couldn't prepare a workbook's final bytes (LibreOffice failed to
      // recalculate it, CL-234): nothing was admitted, and the same file fails the
      // same way again (PUBLISH-REFUSAL-1).
      | 'workbook_not_prepared',
    /** Only with `toolchain_unavailable`, and only when the kind is known. */
    readonly installFailure?: ToolchainInstallFailure
  ) {
    super(`Code operation refused: ${reason}`);
    this.name = 'CodeRunRefusedError';
  }
}

export interface CodeRunInput {
  readonly language: 'python' | 'node';
  readonly script?: string;
  /** Relative to this job's scratch, never a grant or host path. */
  readonly path?: string;
  readonly args?: readonly string[];
  readonly timeoutSeconds?: number;
}

export interface CodeRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly fullOutputPath: string;
  /** The model excerpt omits output retained in the scratch log. */
  readonly truncated: boolean;
  readonly logTruncated: boolean;
  /** Raw output payload bytes omitted from the capped log; excludes stream labels. */
  readonly droppedBytes: number;
  readonly filesChanged: readonly string[];
  readonly stopped: boolean;
  /** Plain words about first-use setup this call waited for, when it did (L3-5). */
  readonly setup?: string;
}

export interface CodePublishInput {
  readonly path: string;
  readonly target: string;
}

/** Bound to trusted job/agent identity; no model-supplied identity or completion flags. */
export interface CodeToolPort {
  run(input: CodeRunInput, control: ExecutionAbortOptions): Promise<CodeRunResult>;
  /** Absent when the composition has no output publisher: no code.publish then. */
  publish?(
    input: CodePublishInput,
    control: ExecutionAbortOptions & { readonly toolCallId: string }
  ): Promise<CodePublishReceipt>;
}

/** C2's receipt, plus the visible notice when a workbook could not be recalculated (CL-234). */
export type CodePublishReceipt = OutputRegistrationReceipt & { readonly notice?: string };
