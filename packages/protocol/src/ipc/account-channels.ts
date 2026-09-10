import { z } from 'zod';
import { accountSessionSchema } from '../entities/account-session.js';
import { defineChannel } from './channel.js';
export const accountChannels = {
  get: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
  signIn: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
  signOut: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
} as const;
