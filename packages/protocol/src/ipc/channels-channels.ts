import { z } from 'zod';
import {
  channelHistoryItemSchema,
  channelPairingInviteSchema,
  channelPlatformSchema,
  channelStatusSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

/** W7 phone-channel read and pairing surface; all writes terminate in utility. */
const channelsChannelDefinitions = {
  status: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(channelStatusSchema),
  }),
  createPairingInvite: defineChannel({
    request: requestCap(
      z.object({ platform: channelPlatformSchema, agentId: runtimeIdSchema }).strict(),
      'Channel-pairing request'
    ),
    response: publicResponseSchema(channelPairingInviteSchema),
  }),
  listHistory: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ items: z.array(channelHistoryItemSchema).max(500) }).strict()
    ),
  }),
  resetIdentity: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ reset: z.literal(true) }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const channelsChannels: Readonly<typeof channelsChannelDefinitions> =
  channelsChannelDefinitions;
