import { z } from 'zod';
import { effortIdSchema } from '../runtime/effort-capability.js';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { idSchema, isoTimestampSchema } from './common.js';

/** Routines share Tasks; this axis does not widen reasoning/fast capabilities. */
export const AGENT_MODEL_ACTIVITIES = ['chat', 'tasks'] as const;
export const agentModelActivitySchema = z.enum(AGENT_MODEL_ACTIVITIES);
export type AgentModelActivity = z.infer<typeof agentModelActivitySchema>;

/** Personal choices retain the exact credential account, never just its provider. */
export const agentActivityModelSelectionSchema = z
  .object({
    providerId: runtimeProviderIdSchema,
    modelId: runtimeModelIdSchema,
    effort: effortIdSchema.nullable(),
    sourceId: idSchema.nullable(),
  })
  .strict()
  .refine(
    (selection) => (selection.providerId === 'worksmith-managed') === (selection.sourceId === null),
    {
      path: ['sourceId'],
      message: 'Personal models require their exact source; managed models have no personal source',
    }
  );
export type AgentActivityModelSelection = z.infer<typeof agentActivityModelSelectionSchema>;

export const agentActivityModelSchema = z
  .object({
    agentId: idSchema,
    activity: agentModelActivitySchema,
    selection: agentActivityModelSelectionSchema,
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
export type AgentActivityModel = z.infer<typeof agentActivityModelSchema>;

/** Null deletes the override: absence is the sole spelling of Same as all work. */
export const setAgentActivityModelRequestSchema = z
  .object({
    agentId: idSchema,
    activity: agentModelActivitySchema,
    selection: agentActivityModelSelectionSchema.nullable(),
  })
  .strict();
export type SetAgentActivityModelRequest = z.infer<typeof setAgentActivityModelRequestSchema>;

/** Storage substrate only; runtime adoption is a separate B1 landing. */
export const setAgentModelFollowsDefaultRequestSchema = z
  .object({ agentId: idSchema, followsDefault: z.boolean() })
  .strict();
export type SetAgentModelFollowsDefaultRequest = z.infer<
  typeof setAgentModelFollowsDefaultRequestSchema
>;
