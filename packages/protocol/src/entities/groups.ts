import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema } from './common.js';

/**
 * Groups (D-A6/D-A12): a named set of agents with a LEAD.
 *
 * The lead is not decoration. `runs(task_id, agent_id) → tasks(id, agent_id)`
 * makes a single task with several agents' runs unrepresentable, and that
 * composite key is the durability spine — so a group chat is a task bound to
 * the lead, and a member contributes by being messaged (A2A) rather than by
 * running inside someone else's task. Every group therefore needs exactly one
 * agent that owns the conversation, and the lead is a member by construction.
 */

export const GROUP_LIMITS = {
  groups: 200,
  membersPerGroup: 16,
  /** Includes retained bindings for members who left; independent of live roster size. */
  taskBindingsPerGroup: 256,
  nameCharacters: 60,
  /**
   * The roster line under a room's name. Clamped rather than unbounded because
   * it is a PREFIX of something a person typed: the store trims it to this, and
   * a schema that accepted more would let a long first message widen every
   * `groups.list` response by the size of a whole prompt.
   */
  lastLineCharacters: 200,
} as const;

/**
 * The dispatch note a member's agent-authored @mention starts another member's
 * turn with (F-GROUP-6, #81): `@<target> — <author> mentioned you in this
 * room. …`. The note is the room's plumbing, not something a person said, and
 * it has no schema field — the sentence's shape IS the durable marker — so
 * every surface that renders or relays turn prompts must recognize it and fold
 * it (F-GROUP-9): the room's transcript merge, the roster row's `lastLine`,
 * and the room record another member's turn reads.
 *
 * The BUILDER stays with the room surface (`agentSummonPrompt`, the desktop's
 * `group-model.ts`); the RECOGNIZER lives here because those surfaces span
 * three import domains — renderer, `packages/db` (which may not import an app)
 * and the agent process (which may not import renderer code) — and a mirrored
 * regex per surface is exactly the drift a text-shaped marker cannot afford.
 * Keep builder and pattern in step; the group-model tests pin the round trip.
 */
const AGENT_SUMMON_NOTE_PATTERN = /^@[^\n]+ — [^\n]+ mentioned you in this room\./u;

/** Whether a turn's prompt is the summon dispatch note rather than speech. */
export function isAgentSummonPrompt(prompt: string): boolean {
  return AGENT_SUMMON_NOTE_PATTERN.test(prompt);
}

export const agentGroupNameSchema = z
  .string()
  .min(1)
  .max(GROUP_LIMITS.nameCharacters)
  .refine((value) => !/[\n\r]/u.test(value), { message: 'A group name is a single line' });

/**
 * The membership invariants, factored out so the summary shape below can carry
 * the SAME two rules rather than a second, drifting copy of them.
 */
const refineGroupMembership = (
  {
    leadAgentId,
    memberIds,
  }: { readonly leadAgentId: string; readonly memberIds: readonly string[] },
  context: z.RefinementCtx
): void => {
  if (!memberIds.includes(leadAgentId)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['memberIds'],
      message: 'The lead agent must be a member of its own group',
    });
  }
  if (new Set(memberIds).size !== memberIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['memberIds'],
      message: 'An agent can join a group only once',
    });
  }
};

/** The room itself, before either refinement or the roster's activity line. */
const agentGroupObjectSchema = z
  .object({
    id: idSchema,
    name: agentGroupNameSchema,
    leadAgentId: idSchema,
    /** Every member, lead included, in join order. */
    memberIds: z.array(idSchema).min(1).max(GROUP_LIMITS.membersPerGroup),
    createdAt: isoTimestampSchema,
    /** Absent/null for an active room; soft deletion retains its history. */
    archivedAt: isoTimestampSchema.nullable().optional(),
  })
  .strict();

export const agentGroupSchema = agentGroupObjectSchema.superRefine(refineGroupMembership);
export type AgentGroup = z.infer<typeof agentGroupSchema>;

/**
 * A room as the ROSTER reads it (Wave C2): the group, plus the one line under
 * its name, when that line was said, and who said it.
 *
 * `lastLine`, `lastActivityAt` and `lastAuthor` describe the same newest
 * eligible user or agent speech row. Agent replies come from their durable
 * assistant snapshot text; empty/redacted rows and internal summon prompts are
 * not speech.
 *
 * A room with no speech and no bound task has three nulls. A bound task with no
 * speech may still expose its opening title and task time as the legacy
 * fallback, with a null author because nobody said that title in the room.
 */
/** Live room work, counted by current members. Unread or failed is never an idle projection. */
export const roomActivitySchema = z
  .object({
    roomId: idSchema,
    state: z.enum(['idle', 'working', 'needs_you']),
    workingCount: z.number().int().nonnegative().max(GROUP_LIMITS.membersPerGroup),
    needsYouCount: z.number().int().nonnegative().max(GROUP_LIMITS.membersPerGroup),
  })
  .strict()
  .superRefine((value, context) => {
    const expected =
      value.needsYouCount > 0 ? 'needs_you' : value.workingCount > 0 ? 'working' : 'idle';
    if (value.state !== expected)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['state'],
        message: 'Room state must match its activity counts',
      });
  });
export type RoomActivity = z.infer<typeof roomActivitySchema>;

export const agentGroupSummarySchema = agentGroupObjectSchema
  .extend({
    /** Present on current room reads. Missing from an older producer means unknown. */
    activity: roomActivitySchema.optional(),
    lastLine: z.string().min(1).max(GROUP_LIMITS.lastLineCharacters).nullable(),
    lastActivityAt: isoTimestampSchema.nullable(),
    /**
     * Author of `lastLine`, using transcript identity: the local user or an
     * agent id. Null for a title fallback or no speech; omitted by older
     * producers.
     */
    lastAuthor: z
      .object({ kind: z.enum(['user', 'agent']), id: runtimeIdSchema })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .superRefine(refineGroupMembership);
export type AgentGroupSummary = z.infer<typeof agentGroupSummarySchema>;

/**
 * Which task carries one member's side of one room.
 *
 * The composite `runs(task_id, agent_id) → tasks(id, agent_id)` key makes a
 * task belong to exactly one agent, and we do not relax it — so a room is not
 * one task with many agents in it, it is one task PER MEMBER, and this is the
 * binding that says which. The group transcript is the merge of those tasks'
 * turns; a member's second message continues its own bound task rather than
 * opening a parallel conversation.
 */
export const groupTaskBindingSchema = z
  .object({
    groupId: idSchema,
    agentId: idSchema,
    taskId: idSchema,
    createdAt: isoTimestampSchema,
  })
  .strict();
export type GroupTaskBinding = z.infer<typeof groupTaskBindingSchema>;

export const createAgentGroupRequestSchema = z
  .object({
    name: agentGroupNameSchema,
    leadAgentId: idSchema,
    /**
     * The members to seed. The lead is added whether or not it appears here, so
     * a caller cannot create a group whose lead is a stranger to it.
     */
    memberIds: z.array(idSchema).max(GROUP_LIMITS.membersPerGroup),
  })
  .strict();
export type CreateAgentGroupRequest = z.infer<typeof createAgentGroupRequestSchema>;

/**
 * Bind the task a member's side of a room runs on.
 *
 * Idempotent by `(groupId, agentId)`: the surface calls this after the FIRST
 * send to each member, and a repeat (a retry, two sends racing) answers with
 * the binding that already exists rather than opening a second conversation.
 */
export const bindGroupTaskRequestSchema = z
  .object({ groupId: idSchema, agentId: idSchema, taskId: idSchema })
  .strict();
export type BindGroupTaskRequest = z.infer<typeof bindGroupTaskRequestSchema>;

/** Add/remove/setLead use the same strict identity pair. */
export const groupMemberRequestSchema = z
  .object({ groupId: runtimeIdSchema, agentId: runtimeIdSchema })
  .strict();
export type GroupMemberRequest = z.infer<typeof groupMemberRequestSchema>;
export const groupIdentityRequestSchema = z.object({ groupId: runtimeIdSchema }).strict();
export type GroupIdentityRequest = z.infer<typeof groupIdentityRequestSchema>;
export const renameGroupRequestSchema = z
  .object({ groupId: runtimeIdSchema, name: agentGroupNameSchema })
  .strict();
export type RenameGroupRequest = z.infer<typeof renameGroupRequestSchema>;
