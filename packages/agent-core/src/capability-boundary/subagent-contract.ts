// These local boundary types graduate to @worksmith/capability-protocol later.
import { z } from 'zod';

import { nonnegativeSafeIntegerSchema } from '../shared/integer-schemas.js';
import type { Result } from '../shared/result.js';

export const SubagentRunIdSchema = z.string().min(1).brand<'SubagentRunId'>();
export type SubagentRunId = z.infer<typeof SubagentRunIdSchema>;

const ToolNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,62}$/, 'subagent allowed tool name must be snake_case (2..63 chars)');

export const SubagentSpawnInputSchema = z
  .object({
    parentAgentRunId: z.string().min(1),
    instructions: z.string().min(1).max(8_000),
    relevantContext: z.string().max(20_000).optional(),
    expectedOutput: z.string().max(2_000).optional(),
    allowedToolNames: z.array(ToolNameSchema).max(100),
    inheritedRefIds: z.array(z.string().min(1)).max(100).default([]),
    model: z
      .object({
        provider: z.string().min(1),
        modelId: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type SubagentSpawnInput = z.infer<typeof SubagentSpawnInputSchema>;

export const SubagentResultSchema = z
  .object({
    subagentRunId: SubagentRunIdSchema,
    summary: z.string().max(8_000),
    resultRefIds: z.array(z.string()).max(50).default([]),
    durationMs: nonnegativeSafeIntegerSchema,
    terminated: z.boolean(),
  })
  .strict();
export type SubagentResult = z.infer<typeof SubagentResultSchema>;

export interface SubagentSuspension {
  readonly kind: 'approval' | 'user_input';
  readonly toolName: string;
  readonly toolCallId: string;
}

export interface SubagentError {
  readonly kind: 'validation_error' | 'tool_error';
  readonly message: string;
  readonly path?: readonly (string | number)[];
  readonly toolName?: string;
  readonly code?: string;
  readonly suspension?: SubagentSuspension;
}

export type SubagentRunner = (
  input: SubagentSpawnInput
) => Promise<Result<SubagentResult, SubagentError>>;
