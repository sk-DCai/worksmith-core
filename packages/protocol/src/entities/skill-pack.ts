import { z } from 'zod';
import {
  contentHashSchema,
  idSchema,
  installScopeSchema,
  isoTimestampSchema,
  riskProfileSchema,
} from './common.js';

/**
 * A skill pack is `SKILL.md` + a manifest (ARCHITECTURE.md §9).
 * Provenance fields let the platform verify what it injects.
 */
export const skillPackSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  scope: installScopeSchema,
  requiredTools: z.array(z.string()).default([]),
  optionalTools: z.array(z.string()).default([]),
  riskProfile: riskProfileSchema,
  sourceName: z.string().min(1),
  sourcePath: z.string().min(1),
  contentHash: contentHashSchema,
  installedAt: isoTimestampSchema,
});

export type SkillPack = z.infer<typeof skillPackSchema>;
