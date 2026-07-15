import { z } from 'zod';
import {
  approvalRequestSchema,
  projectSchema,
  scheduleDefSchema,
  taskSchema,
} from '../entities/index.js';
import { defineChannel } from './channel.js';

/**
 * The typed IPC channel map — the spine of the process boundary
 * (ARCHITECTURE.md §6). The preload surface (`window.worksmith.*`) is
 * generated from this map, namespaced by process: `shell.*`, `agent.*`,
 * `store.*`.
 *
 * NOTE (Phase 1 skeleton): this is a minimal, illustrative map. The
 * renderer<->agent *streaming* contract is the AI SDK UIMessage stream
 * (ARCHITECTURE.md §6) carried over an AI SDK transport, and is intentionally
 * NOT modeled as a request/response channel here.
 */
export const channelMap = {
  /** Main-process window/menu/tray + approval-token authority. */
  shell: {
    getAppVersion: defineChannel({
      request: z.void(),
      response: z.object({ version: z.string() }),
    }),
    mintApprovalToken: defineChannel({
      request: z.object({ approvalId: z.string(), runId: z.string(), toolName: z.string() }),
      response: z.object({ token: z.string(), expiresAt: z.string() }),
    }),
  },

  /** Agent utility process. */
  agent: {
    listApprovals: defineChannel({
      request: z.object({ runId: z.string() }),
      response: z.array(approvalRequestSchema),
    }),
    resolveApproval: defineChannel({
      request: z.object({ approvalId: z.string(), token: z.string(), approved: z.boolean() }),
      response: z.object({ ok: z.boolean() }),
    }),
  },

  /** Data-access surface, owned by the agent process (ARCHITECTURE.md §11). */
  store: {
    listProjects: defineChannel({
      request: z.void(),
      response: z.array(projectSchema),
    }),
    listTasks: defineChannel({
      request: z.object({ projectId: z.string().nullable() }),
      response: z.array(taskSchema),
    }),
    listSchedules: defineChannel({
      request: z.void(),
      response: z.array(scheduleDefSchema),
    }),
  },
} as const;

export type ChannelMap = typeof channelMap;

/** Top-level namespaces exposed on the preload bridge. */
export type ChannelNamespace = keyof ChannelMap;
