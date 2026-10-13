import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';

/**
 * Durable skill decisions (QA 2026-08-04 defect #6). Two decision kinds share
 * one skill-key namespace:
 *
 *   - ENABLEMENT: the skill details switch ("Enabled for all agents") —
 *     whether a skill is globally available at all. Keyed by the skill's
 *     catalogue id (see {@link skillKeySchema}).
 *   - ATTACHMENT: the agent Skills switch — whether an available skill is
 *     switched on for one specific agent.
 *
 * Rows are EXPLICIT USER DECISIONS overlaid on the surfaces' shipped defaults:
 * an absent row means "never decided", so surfaces fall back to their default
 * (fixture) state rather than the store re-seeding defaults it does not own.
 * Disabling a skill globally removes its effective availability for every
 * agent without deleting the per-agent attachment decisions underneath.
 */

/** Bounds on how many decisions one settings read may carry. */
export const SKILL_SETTINGS_LIMITS = {
  enablementRows: 512,
  // 1,024 worst-case rows (128-character agent + skill ids), together with
  // the enablement cap, stay below the locked 512 KiB IPC response ceiling.
  attachmentRows: 1_024,
} as const;

/**
 * One skill's durable key: the skill's catalogue id, verbatim —
 * `worksmith:<skill>` for a skill included with Worksmith, `pack:<name>` for one
 * added from a folder (`:` is inside the runtime-id alphabet). A key whose skill
 * no longer exists stays readable, so a saved decision is never silently lost.
 */
export const skillKeySchema = runtimeIdSchema;

/** An explicit global-availability decision for one installed skill. */
export const skillEnablementDecisionSchema = z
  .object({
    skillKey: skillKeySchema,
    enabled: z.boolean(),
  })
  .strict();
export type SkillEnablementDecision = z.infer<typeof skillEnablementDecisionSchema>;

/** An explicit per-agent attachment decision for one skill. */
export const agentSkillAttachmentDecisionSchema = z
  .object({
    agentId: runtimeIdSchema,
    skillKey: skillKeySchema,
    attached: z.boolean(),
  })
  .strict();
export type AgentSkillAttachmentDecision = z.infer<typeof agentSkillAttachmentDecisionSchema>;

/** The full durable decision set, as every skills surface reads it. */
export const skillSettingsSchema = z
  .object({
    enablement: z.array(skillEnablementDecisionSchema).max(SKILL_SETTINGS_LIMITS.enablementRows),
    attachments: z
      .array(agentSkillAttachmentDecisionSchema)
      .max(SKILL_SETTINGS_LIMITS.attachmentRows),
  })
  .strict();
export type SkillSettings = z.infer<typeof skillSettingsSchema>;

/** Write: record the global-availability decision for one skill. */
export const setSkillEnabledRequestSchema = z
  .object({
    skillKey: skillKeySchema,
    enabled: z.boolean(),
  })
  .strict();
export type SetSkillEnabledRequest = z.infer<typeof setSkillEnabledRequestSchema>;

/** Write: record one agent's attachment decision for one skill. */
export const setAgentSkillAttachmentRequestSchema = z
  .object({
    agentId: runtimeIdSchema,
    skillKey: skillKeySchema,
    attached: z.boolean(),
  })
  .strict();
export type SetAgentSkillAttachmentRequest = z.infer<typeof setAgentSkillAttachmentRequestSchema>;
