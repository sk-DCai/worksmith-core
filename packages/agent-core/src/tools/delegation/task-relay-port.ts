/**
 * L1-4: how the main agent talks to the task agents its conversation started.
 * The trusted side (desktop) proves ownership on the delegation ledger for
 * every call: the sender is the main conversation, never a task agent, and the
 * target is a task agent this conversation started (CL-257).
 */

export type TaskRelayPermissionKey = 'task.status' | 'task.message' | 'task.stop';

export const TASK_STATUS_TOOL_NAME = 'task_status';
export const TASK_MESSAGE_TOOL_NAME = 'task_message';
export const TASK_STOP_TOOL_NAME = 'task_stop';

/** What a relay call answers: data for the model, or a plain refusal it can act on. */
export type TaskRelayOutcome<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly refusal: string };

export interface TaskRelayTarget {
  /** The trusted runtime run the call came from; never model-supplied. */
  readonly senderRuntimeRunId: string;
  readonly taskId: string;
}

export interface TaskRelayStatus {
  readonly title: string;
  readonly status: string;
  /** The task-state file's current content (the database copy), if any step has committed. */
  readonly taskState: string | null;
  readonly recentSteps: readonly {
    readonly at: string;
    readonly kind: string;
    readonly summary: string | null;
  }[];
  readonly outputs: readonly string[];
}

export interface TaskRelayPort {
  status(target: TaskRelayTarget): Promise<TaskRelayOutcome<TaskRelayStatus>>;
  message(
    target: TaskRelayTarget & { readonly senderToolCallId: string; readonly text: string }
  ): Promise<TaskRelayOutcome<{ readonly queued: boolean }>>;
  stop(
    target: TaskRelayTarget & { readonly reason: string }
  ): Promise<TaskRelayOutcome<{ readonly status: string }>>;
}

/**
 * NOT WIRED (L1-4 v1.8): the question relay moves to L1-8b, which owns the
 * suspension and its wait id. When it lands, a task's `ask_user` is relayed up
 * and the answer comes back through this seam, keyed by the wait id. The answer
 * is ONLY the person's own typed composer message (R's F1): the trusted side
 * refuses any answer without a person-authored source message, so the main
 * agent's model can never answer a task's question on the person's behalf.
 */
export interface TaskQuestionRelayPort {
  deliverAnswer(input: {
    readonly waitId: string;
    /** The composer message the person typed; its provenance is checked, never trusted. */
    readonly sourceMessageId: string;
    readonly text: string;
  }): Promise<TaskRelayOutcome<{ readonly delivered: boolean }>>;
}
