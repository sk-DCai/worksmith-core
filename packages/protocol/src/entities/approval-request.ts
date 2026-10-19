import { z } from 'zod';
import { jsonObjectSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/limits.js';
import { idSchema, isoTimestampSchema, riskProfileSchema } from './common.js';
import { grantModeSchema } from './ruleset.js';

/** Lifecycle of a durable approval request (W3 §C). */
export const approvalStatusSchema = z.enum(['waiting', 'approved', 'denied', 'expired']);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

/**
 * Display-safe witness that a remembered approval can be scoped to the
 * admission-frozen conversation. The opaque scope identifier never crosses
 * this boundary; the renderer receives only the human scope kind.
 */
export const approvalRememberScopeSchema = z.enum(['chat', 'thread']);
export type ApprovalRememberScope = z.infer<typeof approvalRememberScopeSchema>;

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
    /** Recorded approval scope; null when no mode was recorded. Never infer from grants. */
    grantMode: grantModeSchema.nullable().optional(),
    /**
     * Utility-authored authority witness for L6 E7. Legacy/unscoped requests
     * default to null; renderers must never infer this from ids or keys.
     */
    rememberScope: approvalRememberScopeSchema.nullable().default(null),
    taskScope: z.boolean().optional(),
  })
  .strict();

type ParsedApprovalRequest = z.infer<typeof approvalRequestSchema>;
/** Input-compatible public type; parsing always materializes legacy omission as null. */
export type ApprovalRequest = Omit<ParsedApprovalRequest, 'rememberScope'> & {
  readonly rememberScope?: ApprovalRememberScope | null;
};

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
    /** Transcript conversation this approval must be rendered within. */
    conversationId: idSchema.optional(),
    /** Additional conversations allowed to show this SAME receiving-run request. */
    originConversationIds: z.array(idSchema).max(16).optional(),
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
    /** Utility-authored, display-safe scope witness; never an opaque scope id. */
    rememberScope: approvalRememberScopeSchema.nullable().default(null),
    taskScope: z.boolean().optional(),
  })
  .strict();
type ParsedApprovalInboxItem = z.infer<typeof approvalInboxItemSchema>;
/** Input-compatible public type; parsing always materializes legacy omission as null. */
export type ApprovalInboxItem = Omit<ParsedApprovalInboxItem, 'rememberScope'> & {
  readonly rememberScope?: ApprovalRememberScope | null;
};
