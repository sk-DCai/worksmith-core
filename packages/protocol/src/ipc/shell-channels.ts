import { z } from 'zod';
import { grantModeSchema, isoTimestampSchema } from '../entities/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { approvalTokenSchema, responseCap } from './channel-schemas.js';
import { notificationChannels } from './notification-channels.js';

/** Main-process window/menu/tray + approval-token authority. */
const shellChannelDefinitions = {
  ...notificationChannels,
  getAppVersion: defineChannel({
    request: z.undefined(),
    response: responseCap(
      z.object({ version: z.string().min(1).max(64) }).strict(),
      'App-version response'
    ),
  }),
  mintApprovalToken: defineChannel({
    request: withSerializedByteCap(
      z
        .object({
          clientRequestId: runtimeIdSchema,
          runId: runtimeIdSchema,
          approvalId: runtimeIdSchema,
          approved: z.boolean(),
          // W3 §D6: the requested persistence is part of the minted capability
          // subject, so a token minted for a one-time allowance can never be
          // replayed to create a standing grant. Defaults to 'once' so W1
          // callers that omit it keep working unchanged.
          grantMode: grantModeSchema.default('once'),
        })
        .strict(),
      RUNTIME_LIMITS.requestBytes,
      'Approval-token request'
    ),
    response: publicResponseSchema(
      z.object({ token: approvalTokenSchema, expiresAt: isoTimestampSchema }).strict()
    ),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const shellChannels: Readonly<typeof shellChannelDefinitions> = shellChannelDefinitions;
