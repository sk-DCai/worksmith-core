import { z } from 'zod';
import { skillPackSchema } from './skill-pack.js';

const identifiers = z
  .array(z.string().min(1).max(100))
  .max(32)
  .refine((values) => new Set(values).size === values.length, 'Duplicate requirements');

/** A bundled instruction definition, not an installed pack or an access grant. */
export const skillDefinitionSchema = skillPackSchema
  .pick({
    id: true,
    name: true,
    riskProfile: true,
    sourceName: true,
    sourcePath: true,
  })
  .extend({
    id: z.string().regex(/^worksmith:[a-z][a-z0-9-]*$/),
    formatVersion: z.literal(1),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().min(1).max(300),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requiredTools: identifiers,
    optionalTools: identifiers,
    requiredCapabilities: identifiers,
    optionalCapabilities: identifiers,
    provenance: z.literal('worksmith-bundled'),
  })
  .strict();
export type SkillDefinition = z.infer<typeof skillDefinitionSchema>;

export const skillUnavailableReasonSchema = z.enum([
  'missing-body',
  'invalid-manifest',
  'incompatible-format',
  'hash-mismatch',
  'duplicate-id',
  'verification-failed',
  'unknown-skill',
  'missing-requirements',
]);
export const verifiedSkillSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      manifest: skillDefinitionSchema,
      body: z.string().min(1).max(32000),
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      id: z.string(),
      reason: skillUnavailableReasonSchema,
    })
    .strict(),
]);
export type VerifiedSkill = z.infer<typeof verifiedSkillSchema>;

/** Complete first-party bodies admitted into one turn; never a permission grant. */
export const SKILL_LOADING_LIMITS = {
  skills: 3,
  bodyChars: 6000,
  totalBodyChars: 11000,
  fragmentChars: 14000,
} as const;
export const loadedSkillContextSchema = z
  .object({
    kind: z.literal('verified-first-party'),
    skills: z
      .array(
        z
          .object({
            id: skillDefinitionSchema.shape.id.max(128),
            version: skillDefinitionSchema.shape.version.max(40),
            contentHash: skillDefinitionSchema.shape.contentHash,
            body: z.string().min(1).max(SKILL_LOADING_LIMITS.bodyChars),
          })
          .strict()
      )
      .min(1)
      .max(SKILL_LOADING_LIMITS.skills),
  })
  .strict()
  .refine(
    (context) =>
      context.skills.reduce((total, skill) => total + skill.body.length, 0) <=
      SKILL_LOADING_LIMITS.totalBodyChars,
    'Skill instruction budget exceeded'
  )
  .refine(
    (context) => new Set(context.skills.map((skill) => skill.id)).size === context.skills.length,
    'Duplicate loaded skill'
  );
export type LoadedSkillContext = z.infer<typeof loadedSkillContextSchema>;
