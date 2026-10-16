import { z } from 'zod';
import { runtimeModelIdSchema, runtimeProviderIdSchema } from '../runtime/provider-descriptor.js';
import { idSchema, isoTimestampSchema } from './common.js';
import { ONBOARDING_KIND_IDS } from './onboarding-kind-id.js';

export const DEFAULT_AGENT_ID = 'assistant' as const;
export const avatarExpressionSchema = z.enum(['open', 'wide', 'happy', 'sleepy', 'wink']);
export type AvatarExpression = z.infer<typeof avatarExpressionSchema>;

const modelEffortSchema = z.enum(['light', 'medium', 'high', 'extra-high', 'ultra']);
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
  /** Absent only on older transports; the original expression is open. */
  avatarExpression: avatarExpressionSchema.optional(),
  accentColor: z.string().regex(/^#[\da-f]{6}$/i),
  description: z
    .string()
    .min(1)
    .regex(/^[^\r\n]+$/),
  persona: z.string().min(1),
  /**
   * Null only for a legacy row whose provider could not be backfilled honestly.
   * Every new write carries an exact provider/model pair.
   */
  defaultProviderId: runtimeProviderIdSchema.nullable(),
  // Legacy rows predate the runtime model-id alphabet. Keep reads permissive so
  // an old/off-catalog literal remains visible and repairable; new writes below
  // still require runtimeModelIdSchema.
  defaultModelId: z.string().min(1),
  defaultEffort: modelEffortSchema,
  /** Missing on older transports means legacy explicit selection. */
  modelFollowsDefault: z.boolean().optional(),
  /** Effective posture; the flag distinguishes inheritance from an override. */
  approvalPosture: approvalPostureSchema,
  approvalFollowsDefault: z.boolean().optional(),
  paused: z.boolean().default(false),
  /**
   * Runtime-owned agents.list summary: leased running/stopping runs in every
   * conversation, including model retry waits. Queued and suspended work is excluded.
   */
  runningRunCount: z.number().int().nonnegative().optional(),
  /** Null for an active roster member; archive preserves the row and transcript. */
  archivedAt: isoTimestampSchema.nullable().optional(),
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
  avatarExpression: avatarExpressionSchema.optional(),
  accentColor: z.string().regex(/^#[\da-f]{6}$/i),
  description: agentDescriptionSchema,
  persona: agentPersonaSchema,
  defaultProviderId: runtimeProviderIdSchema,
  defaultModelId: runtimeModelIdSchema,
  defaultEffort: modelEffortSchema,
  approvalPosture: approvalPostureSchema,
  approvalFollowsDefault: z.boolean().optional(),
} as const;

/**
 * A creation request: every mutable field is required, and the server assigns the
 * identity/timestamps. `paused` is not creatable — a new agent is always active.
 */
export const agentCreateRequestSchema = z
  .object({
    ...agentMutableFields,
    /** Explicit Default intent; older callers name a concrete model. */
    modelFollowsDefault: z.boolean().optional(),
    /**
     * L7-2: `false` creates the agent WITHOUT the in-conversation set-up (L7-6's
     * created agents, and the offline fallback that runs the local script).
     * Not a column: it only decides whether the create starts the driver.
     */
    onboard: z.literal(false).optional(),
    /** Apply the starter's setup during creation, without onboarding or a posture upgrade. */
    kind: z.enum(ONBOARDING_KIND_IDS).optional(),
  })
  .strict();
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
  })
  .refine(
    (patch) => Object.hasOwn(patch, 'defaultProviderId') === Object.hasOwn(patch, 'defaultModelId'),
    {
      message: 'Default provider and model must be changed together',
      path: ['defaultProviderId'],
    }
  );
export type AgentPatch = z.infer<typeof agentPatchSchema>;
