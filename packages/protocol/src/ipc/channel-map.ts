import { z } from 'zod';
import {
  A2A_LIMITS,
  AGENT_ACTIVITY_LIMITS,
  APP_LIMITS,
  agentActivityPageSchema,
  agentCreateRequestSchema,
  agentGroupSchema,
  agentGroupSummarySchema,
  agentPatchSchema,
  agentSchema,
  agentThreadMessageSchema,
  agentThreadPendingReplySchema,
  agentThreadSchema,
  analyticsReadModelSchema,
  appCatalogSchema,
  appConnectionSchema,
  appConnectResultSchema,
  appendTaskTurnRequestSchema,
  approvalGrantSchema,
  approvalInboxItemSchema,
  approvalPostureSchema,
  approvalRequestSchema,
  appToolMatrixSchema,
  archivedTaskListSchema,
  automationInboxItemSchema,
  automationListSchema,
  bindGroupTaskRequestSchema,
  capabilityGrantsSchema,
  channelHistoryItemSchema,
  channelPairingInviteSchema,
  channelPlatformSchema,
  channelStatusSchema,
  connectionStatusSchema,
  createAgentGroupRequestSchema,
  createEventTriggerRequestSchema,
  createScheduleRequestSchema,
  deleteAutomationRequestSchema,
  deleteAutomationResultSchema,
  folderGrantSchema,
  footprintSchema,
  GROUP_LIMITS,
  grantModeSchema,
  groupTaskBindingSchema,
  idSchema,
  isoTimestampSchema,
  markAutomationInboxReadRequestSchema,
  memoryReceiptEntrySchema,
  nonnegativeSafeIntegerSchema,
  projectSchema,
  providerConnectionSchema,
  scheduleDefSchema,
  setAgentSkillAttachmentRequestSchema,
  setAppToolPolicyRequestSchema,
  setAutomationEnabledRequestSchema,
  setAutomationEnabledResultSchema,
  setSkillEnabledRequestSchema,
  setTaskArchivedRequestSchema,
  skillSettingsSchema,
  TASK_TURN_LIMITS,
  taskLifecycleUpdateRequestSchema,
  taskSchema,
  taskTurnSchema,
  triggerDefSchema,
} from '../entities/index.js';
import {
  localModelDiscoverySchema,
  modelCatalogEntrySchema,
  providerSchema,
} from '../providers/index.js';
import {
  ackRunRequestSchema,
  ackRunResponseSchema,
  boundedTextSchema,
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
import { artifactContentSchema, artifactTargetSchema } from './artifact-content.js';
import {
  BROWSER_URL_MAX_LENGTH,
  browserNavigationAckSequenceSchema,
  browserNavigationResultSchema,
  browserViewportBoundsSchema,
} from './browser-navigation.js';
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
 * The category a memory row belongs to on the "What ‹agent› knows" page (W4 §D9).
 * The wire mirrors the durable column, which is nullable: a row the agent captured
 * without a category classification travels as `null` and the page's fallback
 * classifier places it.
 */
const memoryCategorySchema = z.enum(['business', 'preferences', 'people']);

/**
 * A memory row's lifecycle on the wire (W4 §D8). Derived by the utility adapter
 * from the durable row's `is_active`/`superseded_at` columns so the renderer never
 * reasons about the raw supersession chain: a live row is `active`, a soft-archived
 * row is `archived`, and a row a correction replaced is `superseded`.
 */
const memoryItemStatusSchema = z.enum(['active', 'archived', 'superseded']);

/**
 * The soft deep-link a memory row carries back to the moment it was learned
 * (W4 §D10). No foreign key crosses into runs/tasks — provenance is advisory, so
 * every field past the conversation is optional and the renderer treats it as a
 * label, never a lookup key. The whole object is itself optional on the item: a
 * row a user typed on the page was never learned in a conversation, so it carries
 * no provenance at all.
 */
const memoryProvenanceSchema = z
  .object({
    conversationId: idSchema,
    messageId: idSchema.optional(),
    partId: idSchema.optional(),
  })
  .strict();

/**
 * One durable memory row as the "What ‹agent› knows" page reads it (W4 §D8). The
 * shape is the utility adapter's projection of the store row: epoch-millis columns
 * become ISO strings, the supersession chain collapses to a `status`, and only the
 * page-facing fields cross (scope internals, search text, and confidence stay in
 * the utility). `content` is byte-capped like every other free-text field.
 */
const memoryItemSchema = z
  .object({
    id: idSchema,
    category: memoryCategorySchema.nullable(),
    content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
    writtenBy: z.enum(['user', 'agent']),
    pinned: z.boolean(),
    provenance: memoryProvenanceSchema.optional(),
    status: memoryItemStatusSchema,
    version: nonnegativeSafeIntegerSchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();

/**
 * One Regime-A "Apps" capability row (W3 §D `permissions.getEffectiveAccess`):
 * the effective grants for one connection the agent can reach, plus a
 * plain-language label the card renders instead of a connection id.
 */
const capabilityRowSchema = z
  .object({
    connectionId: connectionIdSchema,
    label: z.string().min(1).max(256),
    capabilities: capabilityGrantsSchema,
    readOnlyMode: z.boolean(),
  })
  .strict();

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
            // W3 §D6: the requested persistence is part of the minted capability
            // subject, so a token minted for a one-time allowance can never be
            // replayed to create a standing grant. Defaults to 'once' so W1
            // callers that omit it keep working unchanged.
            grantMode: grantModeSchema.default('once'),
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
    recoverRuntime: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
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
            // W3 (§D6): 'always' additionally mints a standing grant. Defaults to
            // 'once' so existing W1 callers that omit it keep working unchanged.
            grantMode: grantModeSchema.default('once'),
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
      response: publicResponseSchema(
        z.object({ projects: z.array(projectSchema).max(1_000) }).strict()
      ),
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

  /** W6 durable scheduler and hermetic external-event ingress surface. */
  automation: {
    list: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(automationListSchema),
    }),
    createSchedule: defineChannel({
      request: requestCap(createScheduleRequestSchema, 'Create-schedule request'),
      response: publicResponseSchema(z.object({ schedule: scheduleDefSchema }).strict()),
    }),
    createEventTrigger: defineChannel({
      request: requestCap(createEventTriggerRequestSchema, 'Create-event-trigger request'),
      response: publicResponseSchema(z.object({ trigger: triggerDefSchema }).strict()),
    }),
    markInboxRead: defineChannel({
      request: requestCap(markAutomationInboxReadRequestSchema, 'Mark-work-read request'),
      response: publicResponseSchema(z.object({ item: automationInboxItemSchema }).strict()),
    }),
    /** Pause/resume: the persisted flag the claim filter and admission gate read. */
    setEnabled: defineChannel({
      request: requestCap(setAutomationEnabledRequestSchema, 'Set-automation-enabled request'),
      response: publicResponseSchema(setAutomationEnabledResultSchema),
    }),
    delete: defineChannel({
      request: requestCap(deleteAutomationRequestSchema, 'Delete-automation request'),
      response: publicResponseSchema(deleteAutomationResultSchema),
    }),
  },

  /** W6 accounting read model over authoritative tasks/runs/usage/footprints. */
  analytics: {
    read: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(analyticsReadModelSchema),
    }),
  },

  /**
   * Task lifecycle mutations stay utility-owned and independently validated.
   *
   * `list`, `listTurns`, and `appendTurn` are the DURABLE task read path. The
   * renderer used to re-seed its task list from the recorded fixtures on every
   * boot, so a live task disappeared on restart and deep-linking its id landed
   * on "This task can't be opened right now" even though the run was durable
   * (live E2E 2026-07-31). These read the same utility-owned tables every other
   * surface reads; main only proxies (ADDENDUM #7).
   */
  tasks: {
    updateLifecycle: defineChannel({
      request: requestCap(taskLifecycleUpdateRequestSchema, 'Task-lifecycle request'),
      response: publicResponseSchema(z.object({ task: taskSchema }).strict()),
    }),
    list: defineChannel({
      request: requestCap(
        z.object({ projectId: runtimeIdSchema.nullable() }).strict(),
        'Task-list request'
      ),
      response: publicResponseSchema(z.object({ tasks: z.array(taskSchema).max(1_000) }).strict()),
    }),
    listTurns: defineChannel({
      request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Task-turn-list request'),
      response: publicResponseSchema(
        z.object({ turns: z.array(taskTurnSchema).max(TASK_TURN_LIMITS.turnsPerTask) }).strict()
      ),
    }),
    appendTurn: defineChannel({
      request: requestCap(appendTaskTurnRequestSchema, 'Task-turn-append request'),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
    /**
     * Archive or restore one task, and read the archive back.
     *
     * "Archive task" was offered from four places — the sidebar hover icon, two
     * task-header menus and the project menu — and every one of them was a
     * silent no-op with nothing behind it (F-17). These are the missing far
     * side. Both answer with the WHOLE archive set so the renderer's hidden-ids
     * state matches the server after a mutation without a second round trip.
     */
    setArchived: defineChannel({
      request: requestCap(setTaskArchivedRequestSchema, 'Task-archive request'),
      response: publicResponseSchema(archivedTaskListSchema),
    }),
    listArchived: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(archivedTaskListSchema),
    }),
  },

  /** W7 phone-channel read and pairing surface; all writes terminate in utility. */
  channels: {
    status: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(channelStatusSchema),
    }),
    createPairingInvite: defineChannel({
      request: requestCap(
        z.object({ platform: channelPlatformSchema, agentId: runtimeIdSchema }).strict(),
        'Channel-pairing request'
      ),
      response: publicResponseSchema(channelPairingInviteSchema),
    }),
    listHistory: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(
        z.object({ items: z.array(channelHistoryItemSchema).max(500) }).strict()
      ),
    }),
  },

  /**
   * The agents roster (W5 A1). Every channel reads or writes the agents table
   * through the utility (the single writer); main only proxies (ADDENDUM #7).
   * `create` and `update` carry only the mutable fields under tight bounds — the
   * server owns the id and the createdAt/updatedAt timestamps, so a caller can
   * neither claim an identity nor forge provenance. `update` is also how
   * pause/resume travels (a `paused` patch). Handlers land in a later slice.
   */
  agents: {
    list: defineChannel({
      request: z.undefined(),
      response: responseCap(z.array(agentSchema).max(1_000), 'Agent-list response'),
    }),
    get: defineChannel({
      request: requestCap(z.object({ agentId: runtimeIdSchema }).strict(), 'Agent-get request'),
      response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
    }),
    create: defineChannel({
      request: requestCap(agentCreateRequestSchema, 'Agent-create request'),
      response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
    }),
    update: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema, patch: agentPatchSchema }).strict(),
        'Agent-update request'
      ),
      response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
    }),
    /**
     * The Log chip (D-A8, narrowed). One agent's activity, newest first, merged
     * from the four durable sources that already record it — footprints,
     * approval requests, assistant messages and runs. Read-only: everything the
     * Log can act on (Approve/Deny on a held row) travels on the approval
     * channels that already exist.
     */
    listActivity: defineChannel({
      request: requestCap(
        z
          .object({
            agentId: runtimeIdSchema,
            limit: z
              .number()
              .int()
              .min(1)
              .max(AGENT_ACTIVITY_LIMITS.entries)
              .default(AGENT_ACTIVITY_LIMITS.defaultLimit),
          })
          .strict(),
        'Agent-activity request'
      ),
      response: publicResponseSchema(agentActivityPageSchema),
    }),
  },

  /**
   * Agent-to-agent pair threads (D-A5/D-A13). READ-ONLY by construction: there
   * is no channel here that writes a message, because the only writer is the
   * `message_agent` tool inside a gated run. A UI that could post into a pair
   * thread would be a second, ungated path into another agent's inbox.
   */
  a2a: {
    listThreads: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema.nullable() }).strict(),
        'A2A-thread-list request'
      ),
      response: publicResponseSchema(
        z
          .object({
            threads: z.array(agentThreadSchema).max(A2A_LIMITS.threadsPerAgent),
            /*
             * The pairs on this page that are waiting on a reply RIGHT NOW, at
             * most one row per pair. Carried beside the threads rather than on
             * them because it is not a property of the durable row — it is the
             * state of a run on a hidden task, re-derived on every read (see
             * `agentThreadPendingReplySchema`).
             *
             * Defaulted to empty so a producer that has not been taught to
             * project it degrades to "nothing is owed" — the reading that claims
             * the least — instead of failing the whole page at the boundary.
             */
            pending: z
              .array(agentThreadPendingReplySchema)
              .max(A2A_LIMITS.threadsPerAgent)
              .default([]),
          })
          .strict()
      ),
    }),
    listMessages: defineChannel({
      request: requestCap(
        z.object({ threadId: runtimeIdSchema }).strict(),
        'A2A-message-list request'
      ),
      response: publicResponseSchema(
        z
          .object({
            thread: agentThreadSchema,
            messages: z.array(agentThreadMessageSchema).max(A2A_LIMITS.messagesPerThread),
            /** This pair's pending reply, or null when nothing is owed. */
            pending: agentThreadPendingReplySchema.nullable().default(null),
          })
          .strict()
      ),
    }),
  },

  /**
   * The Apps chip (D-A4/D-A9/D-A10). Reads are real against the catalog cache
   * and the existing connection/permission tables; the three connect-arc
   * channels need vendor I/O and answer with a typed inner failure until the
   * Composio lane lands, so no surface is ever shown a fabricated connection.
   * Bucket writes are NOT here — they reuse `permissions.setAgentKey`.
   */
  apps: {
    listConnections: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(
        z.object({ connections: z.array(appConnectionSchema).max(APP_LIMITS.connections) }).strict()
      ),
    }),
    listCatalog: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(appCatalogSchema),
    }),
    connect: defineChannel({
      request: requestCap(
        z.object({ toolkitSlug: runtimeIdSchema }).strict(),
        'App-connect request'
      ),
      response: publicResponseSchema(appConnectResultSchema),
    }),
    completeConnect: defineChannel({
      request: requestCap(
        z.object({ connectionId: connectionIdSchema }).strict(),
        'App-complete-connect request'
      ),
      response: publicResponseSchema(appConnectResultSchema),
    }),
    disconnect: defineChannel({
      request: requestCap(
        z.object({ connectionId: connectionIdSchema }).strict(),
        'App-disconnect request'
      ),
      response: publicResponseSchema(appConnectResultSchema),
    }),
    getToolMatrix: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema, connectionId: connectionIdSchema }).strict(),
        'App-tool-matrix request'
      ),
      response: publicResponseSchema(appToolMatrixSchema),
    }),
    setToolPolicy: defineChannel({
      request: requestCap(setAppToolPolicyRequestSchema, 'App-tool-policy request'),
      response: publicResponseSchema(z.object({ matrix: appToolMatrixSchema }).strict()),
    }),
  },

  /**
   * Multi-agent rooms (D-A6/D-A12, built in Wave C2). One lead per group;
   * membership is a set and is fixed at creation in v1.
   *
   * `list` answers with the ROSTER's shape — the room plus the one line under
   * its name — because that is the only caller, and a second channel that
   * derived the line separately could disagree with the rooms it labelled.
   *
   * `bindTask` is the write that makes a room's transcript possible without
   * relaxing the durability spine: `runs(task_id, agent_id) → tasks(id,
   * agent_id)` binds a task to one agent, so a room is one task PER MEMBER and
   * this records which. It cannot start a run and it cannot widen anything —
   * the run is started through the ordinary gated `agent.startRun` first, and
   * this only records where it belongs.
   */
  groups: {
    list: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(
        z.object({ groups: z.array(agentGroupSummarySchema).max(GROUP_LIMITS.groups) }).strict()
      ),
    }),
    create: defineChannel({
      request: requestCap(createAgentGroupRequestSchema, 'Group-create request'),
      response: publicResponseSchema(z.object({ group: agentGroupSchema }).strict()),
    }),
    listTasks: defineChannel({
      request: requestCap(
        z.object({ groupId: runtimeIdSchema }).strict(),
        'Group-task-list request'
      ),
      response: publicResponseSchema(
        z
          .object({
            bindings: z.array(groupTaskBindingSchema).max(GROUP_LIMITS.membersPerGroup),
          })
          .strict()
      ),
    }),
    bindTask: defineChannel({
      request: requestCap(bindGroupTaskRequestSchema, 'Group-task-bind request'),
      response: publicResponseSchema(z.object({ binding: groupTaskBindingSchema }).strict()),
    }),
  },

  /**
   * The workspace's Composio API key (D-A11; lane B4's backend, wired in Wave
   * C's integration). Like `models.connectProvider`, `setKey` carries a
   * plaintext secret and TERMINATES IN MAIN, which wraps it with `safeStorage`
   * and answers with nothing but "there is now a key".
   *
   * NOTHING READS THE KEY BACK. There is no `getKey` and there must never be
   * one: a key a surface can render — even masked — is a key that reaches a
   * screenshot. `getStatus` answers the only two bits any surface needs, and
   * `encryptionAvailable` is what lets a card say "secure storage is locked"
   * instead of failing a save with no explanation.
   *
   * `configured` means the VAULT holds a key. An environment-supplied
   * `COMPOSIO_API_KEY` is a separate, equally valid source that this channel
   * neither sees nor owns, so a `false` here does not mean the app is offline —
   * the surfaces say exactly that.
   */
  composio: {
    getStatus: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(
        z.object({ configured: z.boolean(), encryptionAvailable: z.boolean() }).strict()
      ),
    }),
    setKey: defineChannel({
      request: requestCap(
        z.object({ apiKey: z.string().min(1).max(512) }).strict(),
        'Composio-key request'
      ),
      response: publicResponseSchema(z.object({ configured: z.literal(true) }).strict()),
    }),
    clearKey: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(z.object({ configured: z.literal(false) }).strict()),
    }),
  },

  /**
   * Durable skill decisions (QA 2026-08-04 #6). The plugin-detail switch is
   * the GLOBAL availability of an installed plugin skill; the agent Skills
   * switch is that agent's PER-AGENT attachment of an available skill. Both
   * surfaces read these channels instead of component-local state, and every
   * write terminates in the utility's skill-settings store — main only
   * proxies (ADDENDUM #7). Writes answer with the full updated decision set
   * so every open surface reconciles from one authoritative response.
   */
  skills: {
    getSettings: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(skillSettingsSchema),
    }),
    setSkillEnabled: defineChannel({
      request: requestCap(setSkillEnabledRequestSchema, 'Set-skill-enabled request'),
      response: publicResponseSchema(z.object({ settings: skillSettingsSchema }).strict()),
    }),
    setAgentAttachment: defineChannel({
      request: requestCap(
        setAgentSkillAttachmentRequestSchema,
        'Set-agent-skill-attachment request'
      ),
      response: publicResponseSchema(z.object({ settings: skillSettingsSchema }).strict()),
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
    listLocalModels: defineChannel({
      request: requestCap(
        z.object({ connectionId: connectionIdSchema }).strict(),
        'Local-model-list request'
      ),
      response: publicResponseSchema(localModelDiscoverySchema),
    }),
  },

  /**
   * The built-in browser side panel (spec 04 §5c; QA remediation #4). Both
   * channels terminate in MAIN, which owns the isolated guest surface and the
   * navigation policy: the renderer sends the raw typed input, main normalizes
   * and validates it (http/https only, `resolveBrowserNavigationTarget`) and
   * answers with the honest outcome — loaded, blocked, or failed. The renderer
   * never gets to claim a navigation happened; only main's verdict does.
   * `setViewport` mirrors the panel's content-area geometry so main can place
   * the guest view; no page content crosses in either direction.
   */
  browser: {
    navigate: defineChannel({
      request: requestCap(
        z.object({ url: z.string().min(1).max(BROWSER_URL_MAX_LENGTH) }).strict(),
        'Browser-navigate request'
      ),
      response: publicResponseSchema(browserNavigationResultSchema),
    }),
    setViewport: defineChannel({
      request: requestCap(
        z
          .object({
            bounds: browserViewportBoundsSchema,
            visible: z.boolean(),
            navigationSequence: browserNavigationAckSequenceSchema,
          })
          .strict(),
        'Browser-viewport request'
      ),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
  },

  /**
   * The Home "Needs your decision" inbox (W3 §D2). Additive to the per-run
   * `agent.listApprovals` channel (which task-view still uses, ADDENDUM #5). Its
   * handler routes main → supervisor `approval.list-inbox` → utility store; main
   * never opens SQLite (ADDENDUM #7). Handlers land in a later slice.
   */
  approvals: {
    listInbox: defineChannel({
      request: z.undefined(),
      response: responseCap(
        z.object({ items: z.array(approvalInboxItemSchema).max(256) }).strict(),
        'Approval-inbox response'
      ),
    }),
  },

  /**
   * The job-card permission surfaces (W3 §D, Regime A/B). Every channel here
   * reads or writes the product DB through the utility (the single writer); main
   * only proxies (ADDENDUM #7). Handlers land in a later slice.
   */
  permissions: {
    getEffectiveAccess: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema }).strict(),
        'Effective-access request'
      ),
      response: responseCap(
        z
          .object({
            apps: z.array(capabilityRowSchema).max(1_000),
            machine: z
              .object({
                folders: z.array(folderGrantSchema).max(1_000),
                posture: approvalPostureSchema,
              })
              .strict(),
          })
          .strict(),
        'Effective-access response'
      ),
    }),
    setAgentKey: defineChannel({
      request: requestCap(
        z
          .object({
            agentId: runtimeIdSchema,
            connectionId: connectionIdSchema,
            capabilities: capabilityGrantsSchema,
            readOnlyMode: z.boolean(),
          })
          .strict(),
        'Set-agent-key request'
      ),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
    setFolderGrant: defineChannel({
      request: requestCap(
        z
          .object({
            agentId: runtimeIdSchema,
            path: z.string().min(1).max(4_096),
            read: z.boolean(),
            write: z.boolean(),
          })
          .strict(),
        'Set-folder-grant request'
      ),
      response: publicResponseSchema(z.object({ grant: folderGrantSchema }).strict()),
    }),
    deleteFolderGrant: defineChannel({
      request: requestCap(
        z.object({ grantId: runtimeIdSchema }).strict(),
        'Delete-folder-grant request'
      ),
      response: publicResponseSchema(z.object({ deleted: z.literal(true) }).strict()),
    }),
    setPosture: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema, posture: approvalPostureSchema }).strict(),
        'Set-posture request'
      ),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
    listGrants: defineChannel({
      request: requestCap(z.object({ agentId: runtimeIdSchema }).strict(), 'List-grants request'),
      response: responseCap(
        z.object({ grants: z.array(approvalGrantSchema).max(1_000) }).strict(),
        'List-grants response'
      ),
    }),
    revokeGrant: defineChannel({
      request: requestCap(z.object({ grantId: runtimeIdSchema }).strict(), 'Revoke-grant request'),
      response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
    }),
  },

  /**
   * The "What ‹agent› knows" surface (W4 §D8). Every channel reads or writes the
   * memory tables through the utility (the single writer); main only proxies. A
   * user adding a row (`addItem`) creates it directly with `writtenBy:'user'` — a
   * user-supplied row never dedups away. A page edit (`updateItem`) updates the
   * record in place under an optimistic version guard, since a page edit is the
   * user correcting the record itself, not a conversational correction that
   * supersedes. Archive and pin also carry the version so a stale write conflicts
   * rather than clobbering. Changes are durable at once but reach a running
   * agent's context only the next time it starts a task (W4 §D6).
   */
  memory: {
    listForAgent: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema, includeArchived: z.boolean() }).strict(),
        'Memory-list request'
      ),
      response: responseCap(
        z.object({ items: z.array(memoryItemSchema).max(1_000) }).strict(),
        'Memory-list response'
      ),
    }),
    addItem: defineChannel({
      request: requestCap(
        z
          .object({
            agentId: runtimeIdSchema,
            category: memoryCategorySchema,
            content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
          })
          .strict(),
        'Memory-add request'
      ),
      response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
    }),
    updateItem: defineChannel({
      request: requestCap(
        z
          .object({
            itemId: runtimeIdSchema,
            content: boundedTextSchema(RUNTIME_LIMITS.textBytes),
            version: nonnegativeSafeIntegerSchema,
          })
          .strict(),
        'Memory-update request'
      ),
      response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
    }),
    archiveItem: defineChannel({
      request: requestCap(
        z.object({ itemId: runtimeIdSchema, version: nonnegativeSafeIntegerSchema }).strict(),
        'Memory-archive request'
      ),
      response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
    }),
    pinItem: defineChannel({
      request: requestCap(
        z
          .object({
            itemId: runtimeIdSchema,
            pinned: z.boolean(),
            version: nonnegativeSafeIntegerSchema,
          })
          .strict(),
        'Memory-pin request'
      ),
      response: publicResponseSchema(z.object({ item: memoryItemSchema }).strict()),
    }),
  },

  /**
   * The footprint read models (W3 §D9): the per-task Files ledger and the
   * per-run Outputs/Sources summary. Read-only; utility-backed like the rest.
   *
   * `readArtifact` extends the namespace from "what did this task touch" to
   * "and what does that file SAY" (E2E-SCENARIOS §D2). It lives here, beside
   * `listForTask`, because a footprint of the requested task is the only thing
   * it will read: the authorization subject is the footprint, not the path.
   * Unlike its neighbours it is NOT a plain relay — main authorizes it against
   * the run's own folder grants and canonicalizes the path before reading (see
   * main/artifact-content-relay.ts).
   */
  footprints: {
    readArtifact: defineChannel({
      request: requestCap(
        z.object({ taskId: runtimeIdSchema, target: artifactTargetSchema }).strict(),
        'Artifact-read request'
      ),
      response: publicResponseSchema(artifactContentSchema),
    }),
    listForTask: defineChannel({
      request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Footprint-list request'),
      response: responseCap(
        z.object({ footprints: z.array(footprintSchema).max(1_000) }).strict(),
        'Footprint-list response'
      ),
    }),
    summaryForRun: defineChannel({
      request: requestCap(
        z.object({ runId: runtimeIdSchema }).strict(),
        'Footprint-summary request'
      ),
      response: responseCap(
        z
          .object({
            outputs: z.array(footprintSchema).max(1_000),
            sources: z.array(footprintSchema).max(1_000),
            counts: z
              .object({
                approvalsAsked: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
                approvalsGranted: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
              })
              .strict(),
            /**
             * Memory the run's curation produced or reinforced (INTENT: "Memory
             * extraction is a consequence, so it appears on the task receipt").
             * OPTIONAL and additive: a producer without a memory runtime wired
             * omits it and the receipt renders exactly as before.
             */
            memory: z.array(memoryReceiptEntrySchema).max(16).optional(),
          })
          .strict(),
        'Footprint-summary response'
      ),
    }),
  },
} as const;

export type ChannelMap = typeof channelMap;

/** Top-level namespaces exposed on the preload bridge. */
export type ChannelNamespace = keyof ChannelMap;
