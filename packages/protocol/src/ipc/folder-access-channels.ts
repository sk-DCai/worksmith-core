import { z } from 'zod';
import { approvalPostureSchema } from '../entities/agent.js';
import { folderGrantSchema } from '../entities/connection.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { capabilityRowSchema } from './effective-access-channel.js';

/** The user chooses a native location; renderer input never supplies its path. */
export const folderAccessChannels = {
  restoreWorkspace: defineChannel({
    request: z.object({ agentId: runtimeIdSchema }).strict(),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  chooseFolder: defineChannel({
    request: z.object({ agentId: runtimeIdSchema, mode: z.enum(['read', 'read_write']) }).strict(),
    response: publicResponseSchema(
      z.discriminatedUnion('cancelled', [
        z.object({ cancelled: z.literal(true) }).strict(),
        z.object({ cancelled: z.literal(false), grant: folderGrantSchema }).strict(),
      ])
    ),
  }),
} as const;

export const workspaceAccessSchema = z
  .object({
    state: z.enum(['ready', 'read_only', 'revoked', 'unavailable', 'legacy']),
    unavailableReason: z.enum(['restore_folder_access', 'restore_profile_location']).nullable(),
    canRestore: z.boolean(),
  })
  .strict();
export type WorkspaceAccess = z.infer<typeof workspaceAccessSchema>;

export const machineAccessResponseSchema = z
  .object({
    apps: z.array(capabilityRowSchema).max(1_000),
    machine: z
      .object({
        folders: z.array(folderGrantSchema).max(1_000),
        workspace: workspaceAccessSchema.optional(),
        posture: approvalPostureSchema,
        postureFollowsDefault: z.boolean().optional(),
      })
      .strict(),
  })
  .strict();
