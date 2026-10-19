import { z } from 'zod';
import { accountSessionSchema } from '../entities/account-session.js';
import {
  accountCreditSchema,
  accountUsagePageSchema,
  accountUsageRequestSchema,
} from '../entities/account-usage.js';
import { managedCatalogueSchema } from '../entities/managed-catalogue.js';
import { taskUsageRequestSchema, taskUsageSchema } from '../entities/task-usage.js';
import { defineChannel } from './channel.js';
export const accountChannels = {
  get: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
  catalogue: defineChannel({ request: z.undefined(), response: managedCatalogueSchema.nullable() }),
  /** Null means signed out/unconfigured; failed verification or balance reads reject. */
  credit: defineChannel({ request: z.undefined(), response: accountCreditSchema.nullable() }),
  usage: defineChannel({
    request: accountUsageRequestSchema,
    response: accountUsagePageSchema.nullable(),
  }),
  taskUsage: defineChannel({
    request: taskUsageRequestSchema,
    response: taskUsageSchema.nullable(),
  }),
  signIn: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
  signOut: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
  /** Takes back an unfinished sign-in, as closing its window does. Never a sign-out. */
  withdrawSignIn: defineChannel({ request: z.undefined(), response: accountSessionSchema }),
} as const;

/** Keep the large base declaration and account namespace as named type references. */
export function withAccountChannels<Map extends object>(
  base: Map
): Map & { readonly account: typeof accountChannels } {
  return { ...base, account: accountChannels };
}
