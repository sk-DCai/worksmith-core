import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { runtimeModelIdSchema } from '../runtime/provider-descriptor.js';
import { modelPinSchema } from './agent-model-pin.js';
import { isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';
import { sourceEligibilitySchema } from './inference-source.js';

/** Public projection, produced ONLY after service-side Clerk verification/allowlisting. */
export const signedInTesterSchema = z
  .object({
    accountId: runtimeIdSchema,
    clerkUserId: z.string().min(1).max(128),
    /** Stable account provisioning receipt, not a session or agent creation ID. */
    provisioningId: runtimeIdSchema,
  })
  .strict();
export type SignedInTester = z.infer<typeof signedInTesterSchema>;

/** Resettable simulated test entitlement. Never a balance or upstream spending guarantee. */
export const privateTestAllowanceSchema = z
  .object({
    kind: z.literal('private_test'),
    revision: nonnegativeSafeIntegerSchema,
    state: z.enum(['available', 'exhausted', 'paused']),
  })
  .strict();
export type PrivateTestAllowance = z.infer<typeof privateTestAllowanceSchema>;

/** Same source/model/effort pin as BYOK; service validates catalogue membership at dispatch. */
export const managedModelSelectionSchema = modelPinSchema
  .extend({
    modelId: runtimeModelIdSchema,
  })
  .strict();
export type ManagedModelSelection = z.infer<typeof managedModelSelectionSchema>;

/** No provider key reference, endpoint, header or credential bag crosses this boundary. */
export const managedReadinessSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('signed_out') }).strict(),
  z
    .object({
      status: z.literal('ready'),
      tester: signedInTesterSchema,
      allowance: privateTestAllowanceSchema.extend({ state: z.literal('available') }),
      defaults: z
        .object({
          reasoning: managedModelSelectionSchema,
          fast: managedModelSelectionSchema,
        })
        .strict(),
      eligibility: sourceEligibilitySchema.extract(['unrestricted']),
      observedAt: isoTimestampSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      /** Null when verification could not establish an authorized tester. */
      tester: signedInTesterSchema.nullable(),
      allowance: privateTestAllowanceSchema.nullable(),
      reason: z.enum([
        'reauthentication_required',
        'tester_not_allowed',
        'service_unavailable',
        'model_unavailable',
        'allowance_exhausted',
        'test_paused',
      ]),
      observedAt: isoTimestampSchema,
    })
    .strict(),
]);
export type ManagedReadiness = z.infer<typeof managedReadinessSchema>;
