import { z } from 'zod';
import {
  approvalRequestSchema,
  connectionStatusSchema,
  isoTimestampSchema,
  projectSchema,
  providerConnectionSchema,
  scheduleDefSchema,
  taskSchema,
} from '../entities/index.js';
import { modelCatalogEntrySchema, providerSchema } from '../providers/index.js';
import {
  ackRunRequestSchema,
  ackRunResponseSchema,
  createRunStreamSubscriptionValidator,
  getRunRequestSchema,
  getRunResponseSchema,
  publicResponseSchema,
  RUNTIME_LIMITS,
  runStreamControlSchema,
  runStreamDeliverySchema,
  runStreamLifecycleCheckpointSchema,
  runtimeIdSchema,
  runtimeRunSchema,
  startRunRequestSchema,
  startRunResponseSchema,
  stopRunRequestSchema,
  stopRunResponseSchema,
  subscribeRunExchangeSchema,
  subscribeRunRequestSchema,
  subscribeRunResponseSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { defineChannel, defineStreamChannel } from './channel.js';

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);
const approvalTokenSchema = z
  .string()
  .min(16)
  .max(4_096)
  .regex(/^[A-Za-z0-9._~-]+$/u);

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

/**
 * The USER-pasted key value. This is the only plaintext-key field in the entire
 * channel map, and it lives on exactly one channel (`models.connectProvider`),
 * which terminates in main. The field is OPTIONAL: it is present only for a keyed
 * provider — a keyless local provider (e.g. Ollama) omits it entirely, so main
 * skips secure storage for that connection. The raw byte cap on the request
 * bounds the overall size; the length bound here rejects a degenerate empty value
 * (an omitted key is expressed by absence, never an empty string) while leaving
 * per-provider minimum-length validation to the client form (registry
 * `minKeyLength`). The key never enters renderer state, a descriptor, or a
 * connection response — only the resulting handle returns.
 */
const providerKeyInputSchema = z.string().min(1).max(RUNTIME_LIMITS.requestBytes);

/** A non-secret, trusted-side base URL for OpenAI-compatible/base-URL tiles. */
const providerBaseUrlSchema = z.string().min(1).max(2_048);

const connectionIdSchema = runtimeIdSchema;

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
      request: withSerializedByteCap(
        z
          .object({
            clientRequestId: runtimeIdSchema,
            runId: runtimeIdSchema,
            approvalId: runtimeIdSchema,
            approved: z.boolean(),
          })
          .strict(),
        RUNTIME_LIMITS.requestBytes,
        'Approval-token request'
      ),
      response: publicResponseSchema(
        z.object({ token: approvalTokenSchema, expiresAt: isoTimestampSchema }).strict()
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
      request: withSerializedByteCap(
        z.object({ runId: runtimeIdSchema }).strict(),
        RUNTIME_LIMITS.requestBytes,
        'Approval-list request'
      ),
      response: publicResponseSchema(
        z.object({ approval: approvalRequestSchema.nullable() }).strict()
      ),
    }),
    resolveApproval: defineChannel({
      request: withSerializedByteCap(
        z
          .object({
            clientRequestId: runtimeIdSchema,
            runId: runtimeIdSchema,
            approvalId: runtimeIdSchema,
            approved: z.boolean(),
            token: approvalTokenSchema,
          })
          .strict(),
        RUNTIME_LIMITS.requestBytes,
        'Resolve-approval request'
      ),
      response: publicResponseSchema(z.object({ run: runtimeRunSchema }).strict()),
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

  /**
   * Public renderer→main model-management surface. Exactly one channel
   * (`connectProvider`) carries a plaintext key, and it terminates in MAIN,
   * which immediately wraps the key with secure storage and returns only the
   * handle-bearing connection. Every other channel is handle-only: a `key` field
   * is unrepresentable on any of them (all requests are `.strict()`). Provider
   * tiles and the model catalog are static registry data surfaced through a
   * channel so parse-on-both-ends stays uniform.
   */
  models: {
    listProviders: defineChannel({
      request: z.undefined(),
      response: responseCap(z.array(providerSchema).max(1_000), 'Provider-tile response'),
    }),
    listConnections: defineChannel({
      request: z.undefined(),
      response: responseCap(
        z.array(providerConnectionSchema).max(1_000),
        'Provider-connection-list response'
      ),
    }),
    connectProvider: defineChannel({
      request: requestCap(
        z
          .object({
            providerId: runtimeProviderIdSchema,
            accountLabel: z.string().min(1).max(256),
            baseUrl: providerBaseUrlSchema.optional(),
            key: providerKeyInputSchema.optional(),
          })
          .strict(),
        'Connect-provider request'
      ),
      response: publicResponseSchema(z.object({ connection: providerConnectionSchema }).strict()),
    }),
    disconnectProvider: defineChannel({
      request: requestCap(
        z.object({ connectionId: connectionIdSchema }).strict(),
        'Disconnect-provider request'
      ),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
    testConnection: defineChannel({
      request: requestCap(
        z.object({ connectionId: connectionIdSchema }).strict(),
        'Test-connection request'
      ),
      response: publicResponseSchema(z.object({ status: connectionStatusSchema }).strict()),
    }),
    listCatalog: defineChannel({
      request: z.undefined(),
      response: responseCap(z.array(modelCatalogEntrySchema).max(1_000), 'Model-catalog response'),
    }),
  },
} as const;

export type ChannelMap = typeof channelMap;

/** Top-level namespaces exposed on the preload bridge. */
export type ChannelNamespace = keyof ChannelMap;
