import { z } from 'zod';
import { jsonObjectSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema } from './common.js';
import { approvalGrantCategorySchema } from './ruleset.js';

/**
 * A standing "always allow" grant (W3 §D6). Created only from a resolved
 * approval whose `grantMode` was `always`, idempotent by `sourceApprovalId`.
 * On compile a non-expired grant becomes a session-layer allow rule
 * (`approvalGrantCategorySchema`→permission), so in-run "Always allow" and
 * settings toggles share one store.
 *
 * `commandFamily` is null in W3 (the shell family is deferred, D5) and reserved
 * for future `<family>.<subfamily>` scoping. `constraints` is null in W3;
 * `constraints.argsExact` deep-match ranking lands in W5. Soft-revoke keeps the
 * row and sets `expiresAt` to the revocation instant for audit.
 */
export const approvalGrantSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    /** The approval this grant was minted from; one grant per approval. */
    sourceApprovalId: idSchema,
    category: approvalGrantCategorySchema,
    permissionKey: z.string().min(1).max(128),
    pattern: z.string().min(1),
    commandFamily: z.string().min(1).max(128).nullable().default(null),
    constraints: withSerializedByteCap(
      jsonObjectSchema,
      RUNTIME_LIMITS.payloadBytes,
      'Approval-grant constraints'
    )
      .nullable()
      .default(null),
    createdAt: isoTimestampSchema,
    /** Non-null once the grant has expired or was soft-revoked. */
    expiresAt: isoTimestampSchema.nullable().default(null),
  })
  .strict();
export type ApprovalGrant = z.infer<typeof approvalGrantSchema>;
