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
