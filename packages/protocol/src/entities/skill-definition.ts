import { z } from 'zod';
import { skillPackSchema } from './skill-pack.js';

const identifiers = z
  .array(z.string().min(1).max(100))
  .max(32)
  .refine((values) => new Set(values).size === values.length, 'Duplicate requirements');

const skillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const relativeFilePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.includes('\\') &&
      !path.includes('\0') &&
      !path.includes(':') &&
      path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'),
    'File path must stay inside the skill folder'
  );

export const skillSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('first-party') }).strict(),
  z.object({ kind: z.literal('folder'), originalPath: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('url@commit'),
      url: z.string().url(),
      commit: z.string().regex(/^[a-f0-9]{40,64}$/u),
    })
    .strict(),
]);

export const skillFileSchema = z
  .object({
    path: relativeFilePathSchema,
    size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sha256: sha256Schema,
  })
  .strict();

/** A verified skill definition, not an access grant. */
export const skillDefinitionSchema = skillPackSchema
  .pick({
    id: true,
    name: true,
    riskProfile: true,
    sourceName: true,
    sourcePath: true,
  })
  .extend({
    id: z.string().regex(/^(?:worksmith|pack):[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    name: skillNameSchema,
    formatVersion: z.literal(2),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().min(1).max(1024),
    license: z.string().optional(),
    compatibility: z.string().min(1).max(500).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    contentHash: sha256Schema,
    folderHash: sha256Schema,
    files: z
      .array(skillFileSchema)
      .min(1)
      .max(100)
      .refine(
        (files) => new Set(files.map((file) => file.path)).size === files.length,
        'Duplicate file path'
      ),
    requiredTools: identifiers,
    optionalTools: identifiers,
    requiredCapabilities: identifiers,
    optionalCapabilities: identifiers,
    source: skillSourceSchema,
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

/** Freeze the per-turn default from measured kind pack totals once those packs land. */
export function skillTurnBudgetFromKindTotals(kindTotals: readonly number[]): number {
  return kindTotals.reduce((budget, total) => Math.max(budget, total), 11000);
}

/** Skill text admitted into one run, in characters; never a permission grant. */
export const SKILL_LOADING_LIMITS = {
  /** Legacy fixture size only; production loading is bounded by characters. */
  skills: 3,
  /** One skill body, placed in instructions or read with skill.read. */
  bodyChars: 6000,
  // Bodies PLACED in a run's instructions (a chosen or /mentioned skill).
  // L6-1 measured each kind's attached verified body on the three-pack catalogue:
  // website 5,526; spreadsheets 5,545; invoices 5,943 characters (INV-PACK-1).
  // SHEET-PARTS-1 grew the spreadsheets body to 5,828.
  totalBodyChars: skillTurnBudgetFromKindTotals([5_526, 5_828, 5_943]),
  // Skill text READ ON DEMAND with skill.read in one run: bodies and their files.
  // SKILL-BUDGET-1 measured the largest first-party pack read in full, website,
  // at 47,389 characters (body plus every text file within fragmentChars); this
  // adds a 35% margin. It also fits invoices + spreadsheets read together, 46,301.
  readChars: 64000,
  /** The instruction fragment, and the largest single text file one skill.read returns. */
  fragmentChars: 14000,
} as const;
export const loadedSkillContextSchema = z
  .object({
    kind: z.enum(['verified-first-party', 'verified-installed']),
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
      .min(1),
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
