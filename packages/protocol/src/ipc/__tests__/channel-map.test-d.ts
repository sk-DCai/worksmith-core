// Frozen pre-split map from 308ea841. Keep only in this test; do not import in production.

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
  bindGroupTaskRequestSchema,
  capabilityGrantsSchema,
  channelHistoryItemSchema,
  channelPairingInviteSchema,
  channelPlatformSchema,
  channelStatusSchema,
  createAgentGroupRequestSchema,
  folderGrantSchema,
  footprintSchema,
  GROUP_LIMITS,
  grantModeSchema,
  groupTaskBindingSchema,
  isoTimestampSchema,
  memoryReceiptEntrySchema,
  nonnegativeSafeIntegerSchema,
  onboardingActionRequestSchema,
  onboardingActionResultSchema,
  projectSchema,
  runUsagePageSchema,
  scheduleDefSchema,
  setAgentSkillAttachmentRequestSchema,
  setAppToolPolicyRequestSchema,
  setSkillEnabledRequestSchema,
  setTaskArchivedRequestSchema,
  skillSettingsSchema,
  TASK_TURN_LIMITS,
  taskEffectResolutionRequestSchema,
  taskLifecycleUpdateRequestSchema,
  taskSchema,
  taskStepListRequestSchema,
  taskStepPageSchema,
  taskTurnSchema,
  taskUncertainEffectSchema,
  transcriptConnectorCardPartSchema,
} from '../../entities/index.js';
import { verifiedSkillSchema } from '../../entities/skill-definition.js';
import {
  ackRunRequestSchema,
  ackRunResponseSchema,
  boundedTextSchema,
  createRunStreamSubscriptionValidator,
  getRunRequestSchema,
  getRunResponseSchema,
  publicResponseSchema,
  RUNTIME_LIMITS,
  retryRunRequestSchema,
  retryRunResponseSchema,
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
} from '../../runtime/index.js';
import { type accountChannels, withAccountChannels } from '../account-channels.js';
import { agentKeyResponseSchema, patchAgentKeyChannel } from '../agent-key-patch-channel.js';
import { agentLifecycleChannels } from '../agent-lifecycle-channels.js';
import {
  artifactContentSchema,
  artifactReadRequestSchema,
  handedOverContentSchema,
} from '../artifact-content.js';
import { type artifactChannels, withArtifactChannels } from '../artifact-document.js';
import { artifactReadWithOriginalResponseSchema } from '../artifact-original.js';
import { automationChannels } from '../automation-channels.js';
import { browserChannels } from '../browser-channels.js';
import { defineChannel, defineStreamChannel } from '../channel.js';
import type { ChannelMap, ChannelNamespace } from '../channel-map.js';
import { effectiveAccessChannel } from '../effective-access-channel.js';
import { type firstUseChannels, withFirstUseChannels } from '../first-use-channels.js';
import { folderAccessChannels, machineAccessResponseSchema } from '../folder-access-channels.js';
import { groupsChannels } from '../groups-channels.js';
import { memoryCategorySchema, memoryItemSchema } from '../memory-channel-schemas.js';
import { memoryTrashChannel } from '../memory-trash-channel.js';
import { modelsChannels as modelsChannelDefinitions } from '../models-channels.js';
import { notificationChannels } from '../notification-channels.js';
import { transcriptArtifactReferenceChannel } from '../transcript-artifact-reference-channel.js';
import { type transcriptChannels, withTranscriptChannels } from '../transcript-channels.js';
import { workspaceAppPolicyChannels } from '../workspace-app-policy-channels.js';
import { workspaceChannels } from '../workspace-channels.js';

const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);
const approvalTokenSchema = z
  .string()
  .min(16)
  .max(4_096)
  .regex(/^[A-Za-z0-9._~-]+$/u);

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

const connectionIdSchema = runtimeIdSchema;

const permissionsChannelDefinitions = {
  ...folderAccessChannels,
  /** The ONE effective-access read model (plan §4.4) — see its own module. */
  effectiveAccess: effectiveAccessChannel,
  getEffectiveAccess: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema }).strict(),
      'Effective-access request'
    ),
    response: responseCap(machineAccessResponseSchema, 'Effective-access response'),
  }),
  setAgentKey: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          connectionId: connectionIdSchema,
          capabilities: capabilityGrantsSchema,
          readOnlyMode: z.boolean(),
          ifAbsent: z.literal(true).optional(),
          /**
           * L6 F8 selection: make this the account the agent's runs use for
           * the connection's toolkit. OMITTED LEAVES THE CHOICE ALONE — a
           * bucket edit is not a selection, and a card that silently
           * re-pointed which mailbox an agent reaches would be the worst kind
           * of permissions surprise.
           */
          preferred: z.boolean().optional(),
        })
        .strict(),
      'Set-agent-key request'
    ),
    response: publicResponseSchema(
      z.union([
        z.object({ ok: z.literal(true) }).strict(),
        z
          .object({ ok: z.literal(true), created: z.boolean(), grant: agentKeyResponseSchema })
          .strict(),
      ])
    ),
  }),
  patchAgentKey: patchAgentKeyChannel,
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
      z.object({ agentId: runtimeIdSchema, posture: approvalPostureSchema.nullable() }).strict(),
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
} as const;

// A named namespace boundary keeps declaration serialization bounded without
// erasing any concrete request/response schema or caller/handler inference.
interface PermissionsChannels extends Readonly<typeof permissionsChannelDefinitions> {}
const permissionsChannels: PermissionsChannels = permissionsChannelDefinitions;

/**
 * The typed IPC channel map — the spine of the process boundary
 * (ARCHITECTURE.md §6). The preload surface (`window.worksmith.*`) is
 * generated from this map, namespaced by process: `shell.*`, `agent.*`,
 * `store.*`.
 *
 * W1 declares run setup/control here. The schemas do not claim that desktop
 * handlers are installed yet. `subscribeRun` validates
 * setup; its transferred MessagePort carries independently validated
 * RunStreamEnvelope values.
 */
// A named interface preserves exact schemas while bounding declaration serialization.
interface ModelsChannels extends Readonly<typeof modelsChannelDefinitions> {}
const modelsChannels: ModelsChannels = modelsChannelDefinitions;

const a2aChannelDefinitions = {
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
  readHandedOver: defineChannel({
    request: requestCap(
      z
        .object({
          messageId: runtimeIdSchema,
          artifactId: runtimeIdSchema,
          version: z.number().int().positive(),
          contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
        })
        .strict(),
      'Handed-over read request'
    ),
    response: publicResponseSchema(handedOverContentSchema),
  }),
} as const;

// Bounded like the models and permissions namespaces: once L1-7b's error code
// and L5-5b's handed-over read both landed, the base map's inferred type
// exceeded the compiler's declaration-serialization limit (TS7056).
interface A2AChannels extends Readonly<typeof a2aChannelDefinitions> {}
const a2aChannels: A2AChannels = a2aChannelDefinitions;

const agentChannelDefinitions = {
  recoverRuntime: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  retryRun: defineChannel({
    request: retryRunRequestSchema,
    response: retryRunResponseSchema,
  }),
  startRun: defineChannel({
    request: startRunRequestSchema,
    response: startRunResponseSchema,
  }),
  getRun: defineChannel({
    request: getRunRequestSchema,
    response: getRunResponseSchema,
  }),
  getRunUsage: defineChannel({
    request: withSerializedByteCap(
      z
        .object({
          runId: runtimeIdSchema,
          cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        })
        .strict(),
      RUNTIME_LIMITS.requestBytes,
      'Get-run-usage request'
    ),
    response: publicResponseSchema(z.object({ usage: runUsagePageSchema }).strict()),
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
} as const;

interface AgentChannels extends Readonly<typeof agentChannelDefinitions> {}
const agentChannels: AgentChannels = agentChannelDefinitions;

const tasksChannelDefinitions = {
  updateLifecycle: defineChannel({
    request: requestCap(taskLifecycleUpdateRequestSchema, 'Task-lifecycle request'),
    response: publicResponseSchema(z.object({ task: taskSchema }).strict()),
  }),
  list: defineChannel({
    request: requestCap(
      z
        .object({
          projectId: runtimeIdSchema.nullable(),
          taskIds: z.array(runtimeIdSchema).min(1).max(50).optional(),
        })
        .strict(),
      'Task-list request'
    ),
    response: publicResponseSchema(
      z
        .object({
          tasks: z.array(taskSchema).max(1_000),
          /**
           * True when the reply left tasks out: the newest window stops at
           * 1,000 tasks or before the reply would pass the response cap,
           * whichever comes first (TASKS-CAP-1). Absent when nothing was left
           * out. Older tasks stay readable by id.
           */
          hasOlder: z.boolean().optional(),
        })
        .strict()
    ),
  }),
  listTurns: defineChannel({
    request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Task-turn-list request'),
    response: publicResponseSchema(
      z.object({ turns: z.array(taskTurnSchema).max(TASK_TURN_LIMITS.turnsPerTask) }).strict()
    ),
  }),
  listSteps: defineChannel({
    request: requestCap(taskStepListRequestSchema, 'Task-step-list request'),
    response: publicResponseSchema(taskStepPageSchema),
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
  continue: defineChannel({
    request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Task-continue request'),
    response: publicResponseSchema(z.object({ runId: runtimeIdSchema }).strict()),
  }),
  resolveEffect: defineChannel({
    request: requestCap(taskEffectResolutionRequestSchema, 'Task-effect-resolution request'),
    response: publicResponseSchema(z.object({ resolved: z.literal(true) }).strict()),
  }),
  listUncertainEffects: defineChannel({
    request: requestCap(
      z.object({ taskId: runtimeIdSchema }).strict(),
      'Task-uncertain-effects request'
    ),
    response: publicResponseSchema(
      z.object({ effects: z.array(taskUncertainEffectSchema).max(100) }).strict()
    ),
  }),
} as const;

// Bounded the CL-392 way: L1-8b's three task channels pushed the base map's
// inferred type past the compiler's declaration-serialization limit (TS7056).
interface TasksChannels extends Readonly<typeof tasksChannelDefinitions> {}
const tasksChannels: TasksChannels = tasksChannelDefinitions;

const frozenAgentsDefinitions = {
  ...agentLifecycleChannels,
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
  /**
   * L7-2 (ruling D1): one click on a set-up card Worksmith itself drew. The
   * utility runs the action's trusted writer only on that agent's open card,
   * once, and answers with a plain outcome (a refusal is not an error).
   */
  onboardingAction: defineChannel({
    request: requestCap(onboardingActionRequestSchema, 'Onboarding-action request'),
    response: publicResponseSchema(onboardingActionResultSchema),
  }),
} as const;
interface FrozenAgentsChannels extends Readonly<typeof frozenAgentsDefinitions> {}
const frozenAgents: FrozenAgentsChannels = frozenAgentsDefinitions;

const channelMapBase = {
  /** Main-process window/menu/tray + approval-token authority. */
  shell: {
    ...notificationChannels,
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
  agent: agentChannels,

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

  /**
   * W6 durable scheduler and hermetic external-event ingress surface. Declared
   * in `automation-channels.ts`.
   */
  automation: automationChannels,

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
  tasks: tasksChannels,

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
    resetIdentity: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(z.object({ reset: z.literal(true) }).strict()),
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
  agents: frozenAgents,

  /**
   * Agent-to-agent pair threads (D-A5/D-A13). READ-ONLY by construction: there
   * is no channel here that writes a message, because the only writer is the
   * `message_agent` tool inside a gated run. A UI that could post into a pair
   * thread would be a second, ungated path into another agent's inbox.
   */
  a2a: a2aChannels,

  /**
   * The Apps chip (D-A4/D-A9/D-A10). Reads are real against the catalog cache
   * and the existing connection/permission tables; the three connect-arc
   * channels need vendor I/O and answer with a typed inner failure until the
   * Composio lane lands, so no surface is ever shown a fabricated connection.
   * Bucket writes are NOT here — they reuse `permissions.setAgentKey`.
   */
  apps: {
    ...workspaceAppPolicyChannels,
    getConnectionCards: defineChannel({
      request: requestCap(
        z.object({ agentId: runtimeIdSchema, toolkitSlug: runtimeIdSchema }).strict(),
        'Bot app cards request'
      ),
      response: publicResponseSchema(
        z
          .object({ cards: z.array(transcriptConnectorCardPartSchema).max(APP_LIMITS.connections) })
          .strict()
      ),
    }),
    grantConnectionAccess: defineChannel({
      request: requestCap(
        z
          .object({
            agentId: runtimeIdSchema,
            toolkitSlug: runtimeIdSchema,
            connectionId: connectionIdSchema,
          })
          .strict(),
        'Bot app access request'
      ),
      response: publicResponseSchema(
        z
          .object({ cards: z.array(transcriptConnectorCardPartSchema).max(APP_LIMITS.connections) })
          .strict()
      ),
    }),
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
    addMember: groupsChannels.addMember,
    removeMember: groupsChannels.removeMember,
    setLead: groupsChannels.setLead,
    rename: groupsChannels.rename,
    delete: groupsChannels.delete,
    restore: groupsChannels.restore,
    listArchived: groupsChannels.listArchived,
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
            bindings: z.array(groupTaskBindingSchema).max(GROUP_LIMITS.taskBindingsPerGroup),
            /**
             * The bound tasks THEMSELVES, not only which ids they are.
             *
             * `tasks.list` hides every `group_tasks.task_id` on purpose — a
             * room's member task must never be offered as an ordinary chat —
             * and that left the room the one surface unable to say what its own
             * members are carrying. This read is scoped to a single room, which
             * is exactly where those rows belong, so the exclusion stands
             * everywhere else.
             */
            tasks: z.array(taskSchema).max(GROUP_LIMITS.taskBindingsPerGroup),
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
   * Durable skill decisions (QA 2026-08-04 #6). The skill details switch
   * ("Enabled for all agents") is the GLOBAL availability of a skill; the agent
   * Skills switch is that agent's PER-AGENT attachment of an available skill. Both
   * surfaces read these channels instead of component-local state, and every
   * write terminates in the utility's skill-settings store — main only
   * proxies (ADDENDUM #7). Writes answer with the full updated decision set
   * so every open surface reconciles from one authoritative response.
   */
  skills: {
    list: defineChannel({
      request: z.undefined(),
      response: publicResponseSchema(z.array(verifiedSkillSchema)),
    }),
    install: defineChannel({
      request: z.object({}).strict(),
      response: publicResponseSchema(z.array(verifiedSkillSchema)),
    }),
    remove: defineChannel({
      request: requestCap(
        z.object({ id: z.string().regex(/^pack:[a-z0-9]+(?:-[a-z0-9]+)*$/u) }).strict(),
        'Remove-skill request'
      ),
      response: publicResponseSchema(z.array(verifiedSkillSchema)),
    }),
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
   * Public renderer→main model-management surface plus the W4 sources read
   * model. Declared in `models-channels.ts` (plan §7 W4).
   */
  models: modelsChannels,

  browser: browserChannels,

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
  /**
   * The workspace singleton, its rolling spend window, and its suspension set
   * (plan §4.3 / §7 W0b item 6). Declared in `workspace-channels.ts`.
   */
  workspace: workspaceChannels,

  permissions: permissionsChannels,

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
    trash: memoryTrashChannel,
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
      request: requestCap(artifactReadRequestSchema, 'Artifact-read request'),
      response: publicResponseSchema(artifactContentSchema),
    }),
    readArtifactWithOriginal: defineChannel({
      request: requestCap(artifactReadRequestSchema, 'Artifact-read request'),
      response: artifactReadWithOriginalResponseSchema,
    }),
    listForTask: defineChannel({
      request: requestCap(z.object({ taskId: runtimeIdSchema }).strict(), 'Footprint-list request'),
      response: responseCap(
        z.object({ footprints: z.array(footprintSchema).max(1_000) }).strict(),
        'Footprint-list response'
      ),
    }),
    listTranscriptArtifacts: transcriptArtifactReferenceChannel,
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

// Annotated by REFERENCE, never inferred: after L3 + L5 both grew the base
// map, the inferred type of the composed node exceeded the compiler's
// declaration-serialization limit (TS7056). Naming each operand keeps the
// emitted declaration a chain of references instead of one giant expansion.
const channelMapWithTranscript: typeof channelMapBase & {
  readonly transcript: typeof transcriptChannels;
} = withTranscriptChannels(channelMapBase);

const channelMapWithArtifacts: typeof channelMapWithTranscript & {
  readonly artifacts: typeof artifactChannels;
} = withArtifactChannels(channelMapWithTranscript);

const channelMapWithAccount: typeof channelMapWithArtifacts & {
  readonly account: typeof accountChannels;
} = withAccountChannels(channelMapWithArtifacts);

const frozenChannelMap: typeof channelMapWithAccount & {
  readonly firstUse: typeof firstUseChannels;
} = withFirstUseChannels(channelMapWithAccount);

// Compile both directions so neither the composed map nor a schema can widen/narrow.
type Assert<Condition extends true> = Condition;
export type ComposedMatchesFrozen = Assert<
  ChannelMap extends typeof frozenChannelMap ? true : false
>;
export type FrozenMatchesComposed = Assert<
  typeof frozenChannelMap extends ChannelMap ? true : false
>;
export type NamespacesMatchFrozen = Assert<
  ChannelNamespace extends keyof typeof frozenChannelMap ? true : false
>;
export type FrozenNamespacesMatch = Assert<
  keyof typeof frozenChannelMap extends ChannelNamespace ? true : false
>;
