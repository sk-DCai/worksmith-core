import { z } from 'zod';
import { sessionIdentitySchema } from './account-identity.js';
import { managedReadinessSchema } from './private-test-account.js';

/** Public account projection: no SDK client JWT or short-lived bearer. */
export const accountSessionSchema = z
  .object({
    status: z.enum([
      'unconfigured',
      'signed_out',
      'checking',
      'signed_in',
      'reauthentication_required',
      'account_mismatch',
      'tester_not_allowed',
      'unavailable',
    ]),
    canSignOut: z.boolean(),
    profileId: z
      .string()
      .regex(/^[a-f0-9]{32}$/u)
      .nullable(),
    message: z.string().max(512),
    readiness: managedReadinessSchema.nullable(),
    identity: sessionIdentitySchema.optional(),
    identityStatus: z.enum(['ready', 'unavailable']).optional(),
  })
  .strict();
export type AccountSession = z.infer<typeof accountSessionSchema>;
