import { z } from 'zod';
import {
  setWorkspaceAppPolicyRequestSchema,
  workspaceAppPolicySchema,
  workspaceAppPolicySlugSchema,
} from '../entities/index.js';
import { publicResponseSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

export const workspaceAppPolicyChannels = {
  getWorkspacePolicy: defineChannel({
    request: requestCap(
      z.object({ toolkitSlug: workspaceAppPolicySlugSchema }).strict(),
      'Workspace-app-policy read'
    ),
    response: publicResponseSchema(z.object({ policy: workspaceAppPolicySchema }).strict()),
  }),
  setWorkspacePolicy: defineChannel({
    request: requestCap(setWorkspaceAppPolicyRequestSchema, 'Workspace-app-policy write'),
    response: publicResponseSchema(z.object({ policy: workspaceAppPolicySchema }).strict()),
  }),
} as const;
