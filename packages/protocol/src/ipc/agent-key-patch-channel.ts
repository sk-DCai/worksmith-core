import { z } from 'zod';
import { agentKeySchema, capabilityGrantsSchema } from '../entities/agent-key.js';
import { agentKeyPatchSchema } from '../entities/agent-key-patch.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { connectionIdSchema, requestCap } from './channel-schemas.js';

/** Strict wire response; the legacy entity parser keeps its defaults and strip semantics. */
export const agentKeyResponseSchema = agentKeySchema
  .innerType()
  .extend({
    capabilities: capabilityGrantsSchema.strict(),
    readOnlyMode: z.boolean(),
    preferred: z.boolean(),
  })
  .strict()
  .pipe(agentKeySchema);

export const patchAgentKeyChannel = defineChannel({
  request: requestCap(
    z
      .object({
        agentId: runtimeIdSchema,
        connectionId: connectionIdSchema,
        patch: agentKeyPatchSchema,
      })
      .strict(),
    'Patch-agent-key request'
  ),
  response: publicResponseSchema(z.object({ grant: agentKeyResponseSchema }).strict()),
});
