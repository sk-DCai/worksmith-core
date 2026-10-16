import { z } from 'zod';
import {
  approvalGrantSchema,
  approvalPostureSchema,
  capabilityGrantsSchema,
  folderGrantSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { agentKeyResponseSchema, patchAgentKeyChannel } from './agent-key-patch-channel.js';
import { defineChannel } from './channel.js';
import { connectionIdSchema, requestCap, responseCap } from './channel-schemas.js';
import { effectiveAccessChannel } from './effective-access-channel.js';
import { folderAccessChannels, machineAccessResponseSchema } from './folder-access-channels.js';

const permissionsChannelDefinitions = {
  ...folderAccessChannels,
  /** The ONE effective-access read model (plan §4.4) — see its own module. */
  effectiveAccess: effectiveAccessChannel,
  getEffectiveAccess: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema }).strict(),
      'Effective-access request'
    ),
    response: responseCap(machineAccessResponseSchema, 'Effective-access response'),
  }),
  setAgentKey: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          connectionId: connectionIdSchema,
          capabilities: capabilityGrantsSchema,
          readOnlyMode: z.boolean(),
          /** Atomically create only if absent; otherwise return the existing key unchanged. */
          ifAbsent: z.literal(true).optional(),
          /**
           * L6 F8 selection: make this the account the agent's runs use for
           * the connection's toolkit. OMITTED LEAVES THE CHOICE ALONE — a
           * bucket edit is not a selection, and a card that silently
           * re-pointed which mailbox an agent reaches would be the worst kind
           * of permissions surprise.
           */
          preferred: z.boolean().optional(),
        })
        .strict(),
      'Set-agent-key request'
    ),
    response: publicResponseSchema(
      z.union([
        z.object({ ok: z.literal(true) }).strict(),
        z
          .object({ ok: z.literal(true), created: z.boolean(), grant: agentKeyResponseSchema })
          .strict(),
      ])
    ),
  }),
  patchAgentKey: patchAgentKeyChannel,
  setFolderGrant: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          path: z.string().min(1).max(4_096),
          read: z.boolean(),
          write: z.boolean(),
        })
        .strict(),
      'Set-folder-grant request'
    ),
    response: publicResponseSchema(z.object({ grant: folderGrantSchema }).strict()),
  }),
  deleteFolderGrant: defineChannel({
    request: requestCap(
      z.object({ grantId: runtimeIdSchema }).strict(),
      'Delete-folder-grant request'
    ),
    response: publicResponseSchema(z.object({ deleted: z.literal(true) }).strict()),
  }),
  setPosture: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, posture: approvalPostureSchema.nullable() }).strict(),
      'Set-posture request'
    ),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
  listGrants: defineChannel({
    request: requestCap(z.object({ agentId: runtimeIdSchema }).strict(), 'List-grants request'),
    response: responseCap(
      z.object({ grants: z.array(approvalGrantSchema).max(1_000) }).strict(),
      'List-grants response'
    ),
  }),
  revokeGrant: defineChannel({
    request: requestCap(z.object({ grantId: runtimeIdSchema }).strict(), 'Revoke-grant request'),
    response: publicResponseSchema(z.object({ ok: z.literal(true) }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
interface PermissionsChannels extends Readonly<typeof permissionsChannelDefinitions> {}
export const permissionsChannels: PermissionsChannels = permissionsChannelDefinitions;
