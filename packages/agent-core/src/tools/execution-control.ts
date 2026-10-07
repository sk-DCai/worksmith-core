/** Ephemeral execution control; never model input or a serialized permission grant. */
export interface ExecutionAbortOptions {
  readonly abortSignal?: AbortSignal;
}

/**
 * Execution adapters must stop before dispatch/commit when this signal aborts.
 * After an irreversible commit, return the real outcome and preserve its receipt.
 * A process adapter must propagate abort to descendants and acknowledge their
 * termination before settling; E05 supplies that implementation. Pause controls
 * future admission and must not abort this signal for already admitted work.
 */
export interface ExecutionControl {
  readonly abortSignal: AbortSignal;
}

/** Carry both the run stop signal and any narrower attempt timeout to tools. */
export function withExecutionAbortSignal(
  options: unknown,
  runSignal: AbortSignal
): ExecutionAbortOptions {
  const base = options !== null && typeof options === 'object' ? options : {};
  const attemptSignal = (base as ExecutionAbortOptions).abortSignal;
  return {
    ...base,
    abortSignal:
      attemptSignal && attemptSignal !== runSignal
        ? AbortSignal.any([runSignal, attemptSignal])
        : runSignal,
  };
}

/** The lifecycle observed Stop before calling the adapter; no effect was dispatched. */
export class ToolDispatchCancelledError extends Error {
  constructor() {
    super('tool dispatch cancelled');
    this.name = 'AbortError';
  }
}
