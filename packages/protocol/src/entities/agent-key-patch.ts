import { z } from 'zod';
import { capabilityActionSchema, capabilityClassSchema } from './agent-key.js';

/** One field of an existing grant; never an upsert or a cached whole-key replacement. */
export const agentKeyPatchSchema = z.discriminatedUnion('field', [
  z
    .object({
      field: z.literal('capability'),
      capability: capabilityClassSchema,
      value: capabilityActionSchema,
    })
    .strict(),
  z.object({ field: z.literal('readOnlyMode'), value: z.boolean() }).strict(),
  z.object({ field: z.literal('preferred'), value: z.boolean() }).strict(),
]);
export type AgentKeyPatch = z.infer<typeof agentKeyPatchSchema>;
