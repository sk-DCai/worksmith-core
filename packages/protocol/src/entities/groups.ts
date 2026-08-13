import { z } from 'zod';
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
  nameCharacters: 60,
} as const;

export const agentGroupNameSchema = z
  .string()
  .min(1)
  .max(GROUP_LIMITS.nameCharacters)
  .refine((value) => !/[\n\r]/u.test(value), { message: 'A group name is a single line' });

export const agentGroupSchema = z
  .object({
    id: idSchema,
    name: agentGroupNameSchema,
    leadAgentId: idSchema,
    /** Every member, lead included, in join order. */
    memberIds: z.array(idSchema).min(1).max(GROUP_LIMITS.membersPerGroup),
    createdAt: isoTimestampSchema,
  })
  .strict()
  .superRefine(({ leadAgentId, memberIds }, context) => {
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
  });
export type AgentGroup = z.infer<typeof agentGroupSchema>;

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
