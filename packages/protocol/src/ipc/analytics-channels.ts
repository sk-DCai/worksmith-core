import { z } from 'zod';
import { analyticsReadModelSchema } from '../entities/index.js';
import { publicResponseSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';

/** W6 accounting read model over authoritative tasks/runs/usage/footprints. */
const analyticsChannelDefinitions = {
  read: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(analyticsReadModelSchema),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const analyticsChannels: Readonly<typeof analyticsChannelDefinitions> =
  analyticsChannelDefinitions;
