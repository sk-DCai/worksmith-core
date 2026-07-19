import { z } from 'zod';
import { jsonObjectSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema, riskProfileSchema } from './common.js';

/**
 * A typed, pre-redacted approval request crossing the protocol (ARCHITECTURE.md §10).
 * Consent is later minted into an HMAC token by the main process.
 */
export const approvalRequestSchema = z
  .object({
    id: idSchema,
    runId: idSchema,
    toolName: z.string().min(1).max(128),
    riskProfile: riskProfileSchema,
    /** Human-readable summary shown on the approval card. */
    summary: z.string().min(1).max(RUNTIME_LIMITS.errorTextBytes),
    /** Redacted argument preview safe to render. */
    redactedArgs: withSerializedByteCap(
      jsonObjectSchema,
      RUNTIME_LIMITS.payloadBytes,
      'Redacted approval arguments'
    ).default({}),
    requestedAt: isoTimestampSchema,
    /** Approval tokens are scoped to expiry <= 5 min (ARCHITECTURE.md §10). */
    expiresAt: isoTimestampSchema,
  })
  .strict();

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
