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

/**
 * Why the service refused a session. A fixed, coarse vocabulary: never a claim value,
 * vendor message or token fragment. Diagnostic only — it grants and denies nothing.
 */
export const sessionRefusalDetailSchema = z.enum([
  'malformed_authorization',
  'invalid_signature',
  'expired',
  'invalid_token',
  'issuer_mismatch',
  'azp_missing',
  'azp_mismatch',
  'not_session',
  'not_a_tester',
]);
export type SessionRefusalDetail = z.infer<typeof sessionRefusalDetailSchema>;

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
      /** Present when the service refused the session, so the desktop can say why. */
      detail: sessionRefusalDetailSchema.optional(),
      modelUnavailableReason: z.literal('gateway_key_missing').optional(),
      observedAt: isoTimestampSchema,
    })
    .strict(),
]);
export type ManagedReadiness = z.infer<typeof managedReadinessSchema>;
