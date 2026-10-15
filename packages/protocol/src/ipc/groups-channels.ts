import { z } from 'zod';
import {
  agentGroupSchema,
  agentGroupSummarySchema,
  bindGroupTaskRequestSchema,
  createAgentGroupRequestSchema,
  GROUP_LIMITS,
  groupIdentityRequestSchema,
  groupMemberRequestSchema,
  groupTaskBindingSchema,
  renameGroupRequestSchema,
  taskSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

/**
 * Multi-agent rooms (D-A6/D-A12, built in Wave C2). One lead per group;
 * membership is a set. Archived rooms preserve their history and bindings.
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
const groupMutationResponse = publicResponseSchema(
  z.object({ group: agentGroupSummarySchema }).strict()
);
const groupsChannelDefinitions = {
  addMember: defineChannel({
    request: requestCap(groupMemberRequestSchema, 'Group-add-member request'),
    response: groupMutationResponse,
  }),
  removeMember: defineChannel({
    request: requestCap(groupMemberRequestSchema, 'Group-remove-member request'),
    response: groupMutationResponse,
  }),
  setLead: defineChannel({
    request: requestCap(groupMemberRequestSchema, 'Group-set-lead request'),
    response: groupMutationResponse,
  }),
  rename: defineChannel({
    request: requestCap(renameGroupRequestSchema, 'Group-rename request'),
    response: groupMutationResponse,
  }),
  delete: defineChannel({
    request: requestCap(groupIdentityRequestSchema, 'Group-delete request'),
    response: groupMutationResponse,
  }),
  restore: defineChannel({
    request: requestCap(groupIdentityRequestSchema, 'Group-restore request'),
    response: groupMutationResponse,
  }),
  listArchived: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ groups: z.array(agentGroupSummarySchema).max(GROUP_LIMITS.groups) }).strict()
    ),
  }),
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
    request: requestCap(z.object({ groupId: runtimeIdSchema }).strict(), 'Group-task-list request'),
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
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const groupsChannels: Readonly<typeof groupsChannelDefinitions> = groupsChannelDefinitions;
