import { z } from 'zod';
import { idSchema, isoTimestampSchema, riskProfileSchema } from './common.js';

/**
 * A typed, pre-redacted approval request crossing the protocol (ARCHITECTURE.md §10).
 * Consent is later minted into an HMAC token by the main process.
 */
export const approvalRequestSchema = z.object({
  id: idSchema,
  runId: idSchema,
  toolName: z.string().min(1),
  riskProfile: riskProfileSchema,
  /** Human-readable summary shown on the approval card. */
  summary: z.string().min(1),
  /** Redacted argument preview safe to render. */
  redactedArgs: z.record(z.string(), z.unknown()).default({}),
  requestedAt: isoTimestampSchema,
  /** Approval tokens are scoped to expiry <= 5 min (ARCHITECTURE.md §10). */
  expiresAt: isoTimestampSchema,
});

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
