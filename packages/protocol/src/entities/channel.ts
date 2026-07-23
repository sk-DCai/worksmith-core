import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

export const channelPlatformSchema = z.enum(['telegram', 'whatsapp']);
export type ChannelPlatform = z.infer<typeof channelPlatformSchema>;

export const channelConnectionStateSchema = z.enum([
  'disconnected',
  'connecting',
  'connected',
  'failed',
]);

export const channelStatusSchema = z
  .object({
    connectionState: channelConnectionStateSchema,
    pairedAuthors: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    pendingDeliveries: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    pendingActions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    lastActivityAt: isoTimestampSchema.nullable(),
  })
  .strict();
export type ChannelStatus = z.infer<typeof channelStatusSchema>;

export const channelHistoryItemSchema = z
  .object({
    id: idSchema,
    platform: channelPlatformSchema,
    direction: z.enum(['inbound', 'outbound']),
    summary: z.string().min(1).max(500),
    outcome: z.enum(['received', 'sent', 'ignored', 'failed']),
    occurredAt: isoTimestampSchema,
  })
  .strict();
export type ChannelHistoryItem = z.infer<typeof channelHistoryItemSchema>;

export const channelPairingInviteSchema = z
  .object({
    platform: channelPlatformSchema,
    code: z
      .string()
      .length(8)
      .regex(/^[A-Z2-9]+$/u),
    expiresAt: isoTimestampSchema,
  })
  .strict();
export type ChannelPairingInvite = z.infer<typeof channelPairingInviteSchema>;
