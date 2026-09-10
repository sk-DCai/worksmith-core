import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

/** Utility-authored facts captured when a question is raised; never inferred from goal text. */
export const approvalOperationScopeSchema = z
  .object({
    version: z.literal(1),
    runtimeRunId: idSchema,
    taskId: idSchema,
    agentId: idSchema,
    toolName: z.string().min(1).max(128),
    permissionKey: z.string().min(1).max(128),
    target: z.string().min(1).max(16_384),
    account: z
      .object({ connectionId: idSchema, vendorAccountId: z.string().min(1) })
      .strict()
      .nullable(),
    /** Exact-input identity for denial of tools without an expressible resource/action scope. */
    inputHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    repeatable: z.boolean(),
    resourceRevision: z.string().min(1),
    validUntil: isoTimestampSchema,
  })
  .strict();
export type ApprovalOperationScope = z.infer<typeof approvalOperationScopeSchema>;
