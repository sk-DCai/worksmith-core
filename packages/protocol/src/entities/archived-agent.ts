import { z } from 'zod';
import { agentSchema } from './agent.js';

const count = z.number().int().nonnegative().nullable();
/** Recorded at archive, before grants are deleted. Null is an unrecorded legacy count. */
export const archiveEffectsSchema = z
  .object({
    folderGrants: count,
    appKeys: count,
    appRules: count,
    approvalGrants: count,
    schedules: count,
    triggers: count,
    mainBotChoice: z.boolean().nullable(),
  })
  .strict();
export const archivedAgentSchema = z
  .object({
    agent: agentSchema,
    restoreToken: z.string().regex(/^[a-f0-9]{32}$/u),
    notRestored: archiveEffectsSchema,
    transcriptDeleted: z.boolean(),
  })
  .strict();
export type ArchivedAgent = z.infer<typeof archivedAgentSchema>;
export const agentRestoreResultSchema = archivedAgentSchema
  .omit({ restoreToken: true })
  .extend({
    workResumed: z.literal(false),
  })
  .strict();
export type AgentRestoreResult = z.infer<typeof agentRestoreResultSchema>;
