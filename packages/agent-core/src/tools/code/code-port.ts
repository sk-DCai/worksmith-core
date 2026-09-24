import type { OutputRegistrationReceipt } from '../../outputs/index.js';
import type { ExecutionAbortOptions } from '../execution-control.js';

/** Trusted adapters use this fixed discriminator; raw exception text never reaches tools. */
export class CodeOutcomeUnknownError extends Error {
  constructor() {
    super('Code publication outcome is unconfirmed');
    this.name = 'CodeOutcomeUnknownError';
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
  readonly filesChanged: readonly string[];
  readonly stopped: boolean;
}

export interface CodePublishInput {
  readonly path: string;
  readonly target: string;
}

/** Bound to trusted job/agent identity; no model-supplied identity or completion flags. */
export interface CodeToolPort {
  run(input: CodeRunInput, control: ExecutionAbortOptions): Promise<CodeRunResult>;
  publish(
    input: CodePublishInput,
    control: ExecutionAbortOptions & { readonly toolCallId: string }
  ): Promise<OutputRegistrationReceipt>;
}
