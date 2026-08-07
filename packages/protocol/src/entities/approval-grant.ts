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

/**
 * Permission keys the grant vocabulary CANNOT express a standing allowance for.
 *
 * A grant is a pattern over targets, and the only target a command has is its
 * working directory — so a standing grant minted from one command card would
 * read "any allowlisted program under this folder, forever". The gate therefore
 * refuses to mint for `shell.run` (`run-gate-runtime.ts`), which is the safe
 * direction and stays until `commandFamily` above can actually be matched on by
 * the session layer and the evaluator.
 *
 * Refusing was never the defect. The defect was that the approval card kept
 * OFFERING "Always allow this" on those cards, so the button looked live and
 * then evaporated — F-11/F-59 shaped, and F-12 rated the durable version of the
 * same lie HIGH, because the user's "always" persists as a record of a consent
 * that can never take effect.
 *
 * This list is the single place that fact lives, so the gate and the renderer
 * cannot disagree and no surface has to hardcode a tool name.
 */
export const NON_GRANTABLE_PERMISSION_KEYS: readonly string[] = ['shell.run'];

/**
 * Whether "Always allow this" can mint anything for this permission key.
 *
 * An ABSENT key answers true: `permissionKey` is additive-optional on
 * `approvalRequestSchema` for W1 back-compat, and a missing key must not
 * silently withdraw an affordance that works.
 */
export function standingGrantExpressible(permissionKey: string | null | undefined): boolean {
  if (permissionKey === null || permissionKey === undefined) return true;
  return !NON_GRANTABLE_PERMISSION_KEYS.includes(permissionKey);
}
