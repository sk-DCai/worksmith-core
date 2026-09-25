import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import {
  TASK_MESSAGE_TOOL_NAME,
  TASK_STATUS_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  type TaskRelayPermissionKey,
  type TaskRelayPort,
} from './task-relay-port.js';

export interface TaskRelayToolContext {
  readonly port: TaskRelayPort;
  /** The trusted runtime run id of the main conversation's run, or null to refuse. */
  readonly sender: () => string | null;
}

const taskIdSchema = z.string().trim().min(1).max(256);
const statusInput = z.object({ taskId: taskIdSchema }).strict();
const messageInput = z
  .object({ taskId: taskIdSchema, text: z.string().trim().min(1).max(8_000) })
  .strict();
const stopInput = z
  .object({ taskId: taskIdSchema, reason: z.string().trim().min(1).max(2_000) })
  .strict();

/** The model-supplied task id, for the card's target line only (never authority). */
const taskIdOf = (input: unknown): string =>
  typeof input === 'object' &&
  input !== null &&
  'taskId' in input &&
  typeof input.taskId === 'string'
    ? input.taskId
    : '';

const unavailable = { ok: false as const, refusal: 'Task agents cannot be reached from this run.' };

function gated<T extends object>(
  definition: T,
  permissionKey: TaskRelayPermissionKey,
  question: string,
  preview: (input: unknown) => Record<string, unknown>
): T {
  return attachGatedToolMetadata(definition, {
    permissionKey,
    riskProfile: 'low',
    targetKind: 'capability',
    summarize: (input) => ({
      question,
      redactedArgs: preview(input),
      riskProfile: 'low',
      target: `task:${echoToolArgument(taskIdOf(input), 256) ?? 'unknown'}`,
    }),
  });
}

/**
 * The main agent's three relay tools (L1-4). They act only on task agents this
 * conversation started (checked on the delegation ledger by the port), never
 * interrupt the task to answer, and need no approval card by default.
 */
export function buildTaskRelayTools(ctx: TaskRelayToolContext): ToolSet {
  const status = tool({
    description:
      "Check on a task agent this chat started, without disturbing it: its saved task state (goal, decisions, files, open items, next step), its latest steps and its outputs. Use it to answer 'how is it going?'.",
    inputSchema: statusInput,
    async execute(input) {
      const sender = ctx.sender();
      if (sender === null) return unavailable;
      return ctx.port.status({ senderRuntimeRunId: sender, taskId: input.taskId });
    },
  });
  const message = tool({
    description:
      'Send new instructions to a task agent this chat started. The task reads them at its next step; this does not wait for a reply. Write only what the person asked the task to do.',
    inputSchema: messageInput,
    async execute(input, execution) {
      const sender = ctx.sender();
      if (sender === null) return unavailable;
      return ctx.port.message({
        senderRuntimeRunId: sender,
        senderToolCallId: execution.toolCallId,
        taskId: input.taskId,
        text: input.text,
      });
    },
  });
  const stop = tool({
    description:
      'Stop a task agent this chat started, within one step. Give the reason in one short sentence; it is shown on the task.',
    inputSchema: stopInput,
    async execute(input) {
      const sender = ctx.sender();
      if (sender === null) return unavailable;
      return ctx.port.stop({
        senderRuntimeRunId: sender,
        taskId: input.taskId,
        reason: input.reason,
      });
    },
  });
  return {
    [TASK_STATUS_TOOL_NAME]: gated(
      status,
      'task.status',
      'Allow the agent to check on a task?',
      () => ({})
    ),
    [TASK_MESSAGE_TOOL_NAME]: gated(
      message,
      'task.message',
      'Allow the agent to send instructions to a task?',
      (input) => ({
        message:
          (messageInput.safeParse(input).success
            ? echoToolArgument(messageInput.parse(input).text, 160)
            : null) ?? 'Instructions',
      })
    ),
    [TASK_STOP_TOOL_NAME]: gated(stop, 'task.stop', 'Allow the agent to stop a task?', (input) => ({
      reason:
        (stopInput.safeParse(input).success
          ? echoToolArgument(stopInput.parse(input).reason, 160)
          : null) ?? 'Stop',
    })),
  };
}
