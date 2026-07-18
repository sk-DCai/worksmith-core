import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

export const DEFAULT_AGENT_ID = 'assistant' as const;

export const modelEffortSchema = z.enum(['light', 'medium', 'high', 'extra-high', 'ultra']);
export type ModelEffort = z.infer<typeof modelEffortSchema>;

export const approvalPostureSchema = z.enum([
  'ask-before-changes',
  'approve-in-granted',
  'full-access',
]);
export type ApprovalPosture = z.infer<typeof approvalPostureSchema>;

export const agentSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  avatarGlyph: z.string().min(1).max(8),
  accentColor: z.string().regex(/^#[\da-f]{6}$/i),
  description: z
    .string()
    .min(1)
    .regex(/^[^\r\n]+$/),
  persona: z.string().min(1),
  defaultModelId: z.string().min(1),
  defaultEffort: modelEffortSchema,
  approvalPosture: approvalPostureSchema,
  paused: z.boolean().default(false),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
});
export type Agent = z.infer<typeof agentSchema>;
