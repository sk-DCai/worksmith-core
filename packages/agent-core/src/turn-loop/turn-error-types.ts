// Why a turn ended in error, split out of types.ts, which re-exports both.

export type RunAgentTurnErrorKind =
  | 'validation'
  | 'history_unavailable'
  | 'tool_registry_failed'
  | 'tool_lifecycle_failed'
  | 'model_outcome_unknown'
  | 'model_stream_failed'
  | 'model_dispatch_failed'
  | 'model_connection_unavailable'
  | 'model_source_refused'
  | 'model_request_rejected'
  | 'model_rate_limited'
  // L1-7b: the own-key transport retries ran out without reaching the model.
  | 'model_unreachable'
  | 'waiting_for_credit'
  | 'model_usage_fragment_limit'
  | 'tool_calls_unresolved'
  | 'tool_failures_exceeded'
  | 'content_filtered'
  | 'output_limit_exceeded'
  | 'step_limit_exceeded'
  | 'projection_failed'
  | 'memory_failed'
  // W0b guards (§7 item 11): the two runaway shapes a step ceiling alone never
  // catches — a model that answers with nothing, and one that answers with the
  // same thing — each terminalized under its OWN kind so the run records which
  // guard stopped it rather than a generic stream failure.
  | 'empty_responses_exceeded'
  | 'repetition_detected'
  // JEV-DECIDE-1: the host's progress judge was confident the run was going in
  // circles at a decision point (a repeated identical call, or the step limit).
  | 'no_progress_judged'
  // W0b checkpoint (b) (§7 item 6): the attempt-boundary ledger refused the
  // NEXT dispatch of a run that was already admitted. Three kinds rather than
  // one because the three refusals have three different remedies — wait for the
  // window or raise the ceiling, resume the workspace, or price the model — and
  // a run that ends with the generic stream failure tells the user none of them.
  | 'spend_ceiling_reached'
  | 'workspace_suspended'
  | 'model_unpriced'
  // RESUME-TOOLS-1: a resumed step was still open when the app's tools changed
  // (resume-tool-drift.ts), so replaying it could run a definition it was never
  // checked with.
  | 'tools_changed_mid_step'
  // RUN-END-2: a tool step committed, but the checkpoint or context for the
  // NEXT step could not be built. No model call was made for it, so nothing is
  // in doubt; a job pauses with Continue (like the step limit) instead of failing.
  | 'step_preparation_failed';

export interface RunAgentTurnError {
  readonly kind: RunAgentTurnErrorKind;
  readonly message: string;
  readonly correlationId?: string;
  /** Trusted local diagnostics; never included in the public error envelope. */
  readonly fragmentLimit?: {
    readonly limit: number;
    readonly instructionCount: number;
    readonly toolCount: 1;
    readonly totalCount: number;
  };
}
