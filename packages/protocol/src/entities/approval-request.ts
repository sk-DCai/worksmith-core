import { z } from 'zod';
import { jsonObjectSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema, riskProfileSchema } from './common.js';

/** Lifecycle of a durable approval request (W3 §C). */
export const approvalStatusSchema = z.enum(['waiting', 'approved', 'denied', 'expired']);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

/**
 * A typed, pre-redacted approval request crossing the protocol (ARCHITECTURE.md §10).
 * Consent is later minted into an HMAC token by the main process.
 *
 * W3 adds durable read-model fields (`permissionKey`, `agentId`, `taskId`,
 * `question`, `status`, `resolvedAt`). Per ORCHESTRATOR ADDENDUM #4 they are
 * additive-and-optional in S1 so the existing W1 producer
 * (`runtime-service.listApprovals`) keeps compiling; S5/S7 tighten the producer
 * and may then tighten the schema.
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
    /** W3 (optional in S1): the tool's permission key, e.g. `fs.write`. */
    permissionKey: z.string().min(1).max(128).optional(),
    /** W3 (optional in S1): the agent the request belongs to. */
    agentId: idSchema.optional(),
    /** W3 (optional in S1): the task the request belongs to. */
    taskId: idSchema.optional(),
    /** W3 (optional in S1): plain-language question authored by the tool. */
    question: z.string().min(1).max(RUNTIME_LIMITS.errorTextBytes).optional(),
    /**
     * W3 lifecycle status (optional in S1). Left optional rather than
     * `.default()`ed so the inferred output type stays optional and existing W1
     * producers/fixtures that omit it keep compiling (ADDENDUM #4). S5/S7 tighten
     * the producer and may then make this required with a `waiting` default.
     */
    status: approvalStatusSchema.optional(),
    /** W3 (optional in S1): when the request was resolved, else null. */
    resolvedAt: isoTimestampSchema.nullable().optional(),
  })
  .strict();

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

/**
 * A row of the Home "Needs your decision" inbox (W3 §D2). This is the
 * second-surface read model: it carries only display-safe fields, never the raw
 * tool input. `question` and `taskId` are required here — the inbox is a W3-only
 * surface, so unlike {@link approvalRequestSchema} it does not carry W1
 * back-compat optionality.
 */
export const approvalInboxItemSchema = z
  .object({
    id: idSchema,
    runId: idSchema,
    taskId: idSchema,
    agentId: idSchema,
    toolName: z.string().min(1).max(128),
    permissionKey: z.string().min(1).max(128),
    riskProfile: riskProfileSchema,
    question: z.string().min(1).max(RUNTIME_LIMITS.errorTextBytes),
    redactedArgs: withSerializedByteCap(
      jsonObjectSchema,
      RUNTIME_LIMITS.payloadBytes,
      'Redacted inbox arguments'
    ).default({}),
    requestedAt: isoTimestampSchema,
  })
  .strict();
export type ApprovalInboxItem = z.infer<typeof approvalInboxItemSchema>;
