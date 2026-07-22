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

/**
 * Tightly-bounded field schemas for the roster edit surface (W5 A1). The durable
 * {@link agentSchema} keeps looser bounds so a stored row that predates these caps
 * still round-trips; these are the write-path bounds a create/update request must
 * satisfy. `name` and `description` are single-line labels; `persona` is the
 * multi-line instruction block, so it alone permits line breaks.
 */
export const agentNameSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[^\r\n]+$/);
export const agentDescriptionSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\r\n]+$/);
export const agentPersonaSchema = z.string().min(1).max(2_000);

/** The mutable fields a roster edit may set. Server owns id/createdAt/updatedAt. */
const agentMutableFields = {
  name: agentNameSchema,
  avatarGlyph: z.string().min(1).max(8),
  accentColor: z.string().regex(/^#[\da-f]{6}$/i),
  description: agentDescriptionSchema,
  persona: agentPersonaSchema,
  defaultModelId: z.string().min(1).max(256),
  defaultEffort: modelEffortSchema,
  approvalPosture: approvalPostureSchema,
} as const;

/**
 * A creation request: every mutable field is required, and the server assigns the
 * identity/timestamps. `paused` is not creatable — a new agent is always active.
 */
export const agentCreateRequestSchema = z.object(agentMutableFields).strict();
export type AgentCreateRequest = z.infer<typeof agentCreateRequestSchema>;

/**
 * A partial patch over the mutable fields plus `paused` (this is how pause/resume
 * travels). Empty patches are rejected so a no-op write never reaches the store.
 */
export const agentPatchSchema = z
  .object({ ...agentMutableFields, paused: z.boolean() })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'A patch must change at least one field',
  });
export type AgentPatch = z.infer<typeof agentPatchSchema>;
