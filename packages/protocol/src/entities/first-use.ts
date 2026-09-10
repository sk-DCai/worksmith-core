import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { agentCreationIntentSchema } from './agent-creation-intent.js';

/** Editable typing is distinct from a captured creation intent; it may be blank. */
export const firstUseDraftSchema = z.string().max(32_000);
export const firstUseStateSchema = z
  .object({
    profileId: runtimeIdSchema,
    firstRunId: runtimeIdSchema,
    revision: z.number().int().nonnegative().safe(),
    stage: z.enum(['returning', 'draft', 'captured', 'configured', 'agent_created', 'run_started']),
    draft: firstUseDraftSchema,
    intent: agentCreationIntentSchema.nullable(),
    recovered: z.boolean(),
    resetEnabled: z.boolean(),
  })
  .strict();
export const firstUseMutationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('start-task'),
      revision: z.number().int().nonnegative().safe(),
      intentId: runtimeIdSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('create-agent'),
      revision: z.number().int().nonnegative().safe(),
      intentId: runtimeIdSchema,
    })
    .strict(),
  z
    .object({ action: z.literal('configure'), revision: z.number().int().nonnegative().safe() })
    .strict(),
  z.object({ action: z.literal('stop'), operationId: runtimeIdSchema }).strict(),
  z.object({ action: z.literal('read') }).strict(),
  z
    .object({
      action: z.literal('save'),
      revision: z.number().int().nonnegative().safe(),
      draft: firstUseDraftSchema,
    })
    .strict(),
  z
    .object({ action: z.literal('capture'), revision: z.number().int().nonnegative().safe() })
    .strict(),
  z.object({ action: z.literal('edit'), revision: z.number().int().nonnegative().safe() }).strict(),
  z
    .object({ action: z.literal('reset'), revision: z.number().int().nonnegative().safe() })
    .strict(),
]);
export type FirstUseState = z.infer<typeof firstUseStateSchema>;
export type FirstUseMutation = z.infer<typeof firstUseMutationSchema>;
