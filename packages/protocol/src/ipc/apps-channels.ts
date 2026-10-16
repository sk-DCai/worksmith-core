import { z } from 'zod';
import {
  APP_LIMITS,
  appCatalogSchema,
  appConnectionSchema,
  appConnectResultSchema,
  appToolMatrixSchema,
  setAppToolPolicyRequestSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { connectionIdSchema, requestCap } from './channel-schemas.js';
import { workspaceAppPolicyChannels } from './workspace-app-policy-channels.js';

/**
 * The Apps chip (D-A4/D-A9/D-A10). Reads are real against the catalog cache
 * and the existing connection/permission tables; the three connect-arc
 * channels need vendor I/O and answer with a typed inner failure until the
 * Composio lane lands, so no surface is ever shown a fabricated connection.
 * Bucket writes are NOT here — they reuse `permissions.setAgentKey`.
 */
const appsChannelDefinitions = {
  ...workspaceAppPolicyChannels,
  listConnections: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ connections: z.array(appConnectionSchema).max(APP_LIMITS.connections) }).strict()
    ),
  }),
  listCatalog: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(appCatalogSchema),
  }),
  connect: defineChannel({
    request: requestCap(z.object({ toolkitSlug: runtimeIdSchema }).strict(), 'App-connect request'),
    response: publicResponseSchema(appConnectResultSchema),
  }),
  completeConnect: defineChannel({
    request: requestCap(
      z.object({ connectionId: connectionIdSchema }).strict(),
      'App-complete-connect request'
    ),
    response: publicResponseSchema(appConnectResultSchema),
  }),
  disconnect: defineChannel({
    request: requestCap(
      z.object({ connectionId: connectionIdSchema }).strict(),
      'App-disconnect request'
    ),
    response: publicResponseSchema(appConnectResultSchema),
  }),
  getToolMatrix: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, connectionId: connectionIdSchema }).strict(),
      'App-tool-matrix request'
    ),
    response: publicResponseSchema(appToolMatrixSchema),
  }),
  setToolPolicy: defineChannel({
    request: requestCap(setAppToolPolicyRequestSchema, 'App-tool-policy request'),
    response: publicResponseSchema(z.object({ matrix: appToolMatrixSchema }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const appsChannels: Readonly<typeof appsChannelDefinitions> = appsChannelDefinitions;
