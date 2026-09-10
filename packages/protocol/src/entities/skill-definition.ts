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
