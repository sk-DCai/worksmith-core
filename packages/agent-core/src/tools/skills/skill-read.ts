import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  skillDefinitionSchema,
} from '@worksmith/protocol';
import { z } from 'zod';
import type { SkillCataloguePort, SkillCatalogueScope } from './catalogue-port.js';

export const skillReadInputSchema = z
  .object({ name: skillDefinitionSchema.shape.id.max(128) })
  .strict();
export type SkillReadInput = z.infer<typeof skillReadInputSchema>;

export type SkillReadResult =
  | { readonly ok: true; readonly skill: LoadedSkillContext['skills'][number] }
  | { readonly ok: false; readonly reason: 'unavailable'; readonly message: string };

const unavailable = (): SkillReadResult => ({
  ok: false,
  reason: 'unavailable',
  message:
    'That skill is not available to this agent. Use an exact name from the attached skill index.',
});

/** No file access or agent selection: the trusted catalogue remains the read authority. */
export async function readAttachedSkill(
  catalogue: SkillCataloguePort,
  scope: SkillCatalogueScope,
  input: unknown
): Promise<SkillReadResult> {
  const parsed = skillReadInputSchema.safeParse(input);
  if (!parsed.success) return unavailable();
  try {
    // No body cache: detach, disable and verification changes take effect on the next read.
    const result = await catalogue.readAttached({ ...scope, name: parsed.data.name });
    if (result.status !== 'available') return unavailable();
    const context = loadedSkillContextSchema.safeParse({
      kind: 'verified-first-party',
      skills: [result.skill],
    });
    if (!context.success) return unavailable();
    const skill = context.data.skills[0];
    if (!skill || skill.id !== parsed.data.name) return unavailable();
    return { ok: true, skill };
  } catch {
    // Filesystem details and catalogue internals are not model-facing failure text.
    return unavailable();
  }
}
