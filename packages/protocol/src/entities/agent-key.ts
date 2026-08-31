import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

export const capabilityClassSchema = z.enum(['read', 'write', 'send', 'delete']);
export type CapabilityClass = z.infer<typeof capabilityClassSchema>;

export const capabilityActionSchema = z.enum(['allow', 'ask', 'block']);
export type CapabilityAction = z.infer<typeof capabilityActionSchema>;

export const capabilityGrantsSchema = z.object({
  read: capabilityActionSchema,
  write: capabilityActionSchema,
  send: capabilityActionSchema,
  delete: capabilityActionSchema,
});
export type CapabilityGrants = z.infer<typeof capabilityGrantsSchema>;

export const agentKeySchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    connectionId: idSchema,
    capabilities: capabilityGrantsSchema,
    readOnlyMode: z.boolean().default(false),
    /**
     * L6 F8 selection: this agent's chosen account for the connection's toolkit,
     * used only to break a tie between two connected accounts of one toolkit.
     * Defaults false, mirroring the column — a key written before selection
     * existed simply records no choice, which is what an upgrade should say.
     */
    preferred: z.boolean().default(false),
    grantedAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .superRefine(({ capabilities, readOnlyMode }, context) => {
    if (
      readOnlyMode &&
      [capabilities.write, capabilities.send, capabilities.delete].some(
        (action) => action !== 'block'
      )
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Read-only mode requires write, send, and delete capabilities to be blocked',
        path: ['capabilities'],
      });
    }
  });
export type AgentKey = z.infer<typeof agentKeySchema>;
