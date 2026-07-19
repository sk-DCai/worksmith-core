import { z } from 'zod';
import {
  approvalRequestSchema,
  projectSchema,
  scheduleDefSchema,
  taskSchema,
} from '../entities/index.js';
import {
  ackRunRequestSchema,
  ackRunResponseSchema,
  createRunStreamSubscriptionValidator,
  getRunRequestSchema,
  getRunResponseSchema,
  RUNTIME_LIMITS,
  runStreamControlSchema,
  runStreamDeliverySchema,
  runStreamLifecycleCheckpointSchema,
  runtimeIdSchema,
  startRunRequestSchema,
  startRunResponseSchema,
  stopRunRequestSchema,
  stopRunResponseSchema,
  subscribeRunExchangeSchema,
  subscribeRunRequestSchema,
  subscribeRunResponseSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel, defineStreamChannel } from './channel.js';

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);
const approvalTokenSchema = z
  .string()
  .min(16)
  .max(4_096)
  .regex(/^[A-Za-z0-9._~-]+$/u);
const toolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u);

/**
 * The typed IPC channel map — the spine of the process boundary
 * (ARCHITECTURE.md §6). The preload surface (`window.worksmith.*`) is
 * generated from this map, namespaced by process: `shell.*`, `agent.*`,
 * `store.*`.
 *
 * W1 declares the run setup/control commands atomically here. The schemas do
 * not claim that desktop handlers are installed yet. `subscribeRun` validates
 * setup; its transferred MessagePort carries independently validated
 * RunStreamEnvelope values.
 */
export const channelMap = {
  /** Main-process window/menu/tray + approval-token authority. */
  shell: {
    getAppVersion: defineChannel({
      request: z.undefined(),
      response: responseCap(
        z.object({ version: z.string().min(1).max(64) }).strict(),
        'App-version response'
      ),
    }),
    mintApprovalToken: defineChannel({
      request: z
        .object({ approvalId: runtimeIdSchema, runId: runtimeIdSchema, toolName: toolNameSchema })
        .strict(),
      response: responseCap(
        z.object({ token: approvalTokenSchema, expiresAt: z.string().datetime() }).strict(),
        'Approval-token response'
      ),
    }),
  },

  /** Agent utility process. */
  agent: {
    startRun: defineChannel({
      request: startRunRequestSchema,
      response: startRunResponseSchema,
    }),
    getRun: defineChannel({
      request: getRunRequestSchema,
      response: getRunResponseSchema,
    }),
    stopRun: defineChannel({
      request: stopRunRequestSchema,
      response: stopRunResponseSchema,
    }),
    subscribeRun: defineStreamChannel({
      request: subscribeRunRequestSchema,
      response: subscribeRunResponseSchema,
      delivery: runStreamDeliverySchema,
      control: runStreamControlSchema,
      exchange: subscribeRunExchangeSchema,
      checkpoint: runStreamLifecycleCheckpointSchema,
      createStateValidator: createRunStreamSubscriptionValidator,
    }),
    ackRun: defineChannel({
      request: ackRunRequestSchema,
      response: ackRunResponseSchema,
    }),
    listApprovals: defineChannel({
      request: z.object({ runId: runtimeIdSchema }).strict(),
      response: responseCap(z.array(approvalRequestSchema).max(256), 'Approval-list response'),
    }),
    resolveApproval: defineChannel({
      request: z
        .object({
          approvalId: runtimeIdSchema,
          token: approvalTokenSchema,
          approved: z.boolean(),
        })
        .strict(),
      response: responseCap(z.object({ ok: z.boolean() }).strict(), 'Resolve-approval response'),
    }),
  },

  /** Data-access surface, owned by the agent process (ARCHITECTURE.md §11). */
  store: {
    listProjects: defineChannel({
      request: z.undefined(),
      response: responseCap(z.array(projectSchema).max(1_000), 'Project-list response'),
    }),
    listTasks: defineChannel({
      request: z.object({ projectId: runtimeIdSchema.nullable() }).strict(),
      response: responseCap(z.array(taskSchema).max(1_000), 'Task-list response'),
    }),
    listSchedules: defineChannel({
      request: z.undefined(),
      response: responseCap(z.array(scheduleDefSchema).max(1_000), 'Schedule-list response'),
    }),
  },
} as const;

export type ChannelMap = typeof channelMap;

/** Top-level namespaces exposed on the preload bridge. */
export type ChannelNamespace = keyof ChannelMap;
