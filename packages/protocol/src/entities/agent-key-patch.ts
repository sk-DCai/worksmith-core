import { z } from 'zod';
import { capabilityActionSchema, capabilityClassSchema } from './agent-key.js';

/** One edit of an existing grant; never an upsert or a cached whole-key replacement. */
export const agentKeyPatchSchema = z.discriminatedUnion('field', [
  z
    .object({
      field: z.literal('capability'),
      capability: capabilityClassSchema,
      value: capabilityActionSchema,
    })
    .strict(),
  /**
   * true atomically blocks write/send/delete and sets the flag, even if previously allowed
   * or ask. false clears only the flag, retaining capability decisions. Both return the
   * full updated grant. While true, capability patches to allow/ask on write/send/delete
   * still return validation_error without changing any field.
   */
  z.object({ field: z.literal('readOnlyMode'), value: z.boolean() }).strict(),
  z.object({ field: z.literal('preferred'), value: z.boolean() }).strict(),
]);
export type AgentKeyPatch = z.infer<typeof agentKeyPatchSchema>;
