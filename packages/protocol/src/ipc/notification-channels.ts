import { z } from 'zod';
import {
  notificationClickTargetSchema,
  notificationDeliveryStatusSchema,
  notificationsSettingsSchema,
} from '../entities/index.js';
import { publicResponseSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

const stateSchema = z
  .object({
    settings: notificationsSettingsSchema,
    deliveryStatus: notificationDeliveryStatusSchema,
  })
  .strict();

export const notificationChannels = {
  getNotificationSettings: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(stateSchema),
  }),
  updateNotificationSettings: defineChannel({
    request: requestCap(notificationsSettingsSchema.partial().strict(), 'Notification settings'),
    response: publicResponseSchema(stateSchema),
  }),
  consumeNotificationClick: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ target: notificationClickTargetSchema.nullable() }).strict()
    ),
  }),
} as const;
