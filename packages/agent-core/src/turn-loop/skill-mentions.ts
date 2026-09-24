import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  SKILL_LOADING_LIMITS,
} from '@worksmith/protocol';
import type { SkillIndexEntry } from '../tools/skills/catalogue-port.js';
import type { SkillContextProvider, SkillContextRequest } from './skill-context-port.js';

// The composer inserts a skill as `/short-name ` (trigger-menu-model.ts `skillCommandId`).
const MENTION = /(?:^|\s)\/([a-z][a-z0-9-]*)(?=$|[\s.,;:!?)])/gu;

/**
 * Catalogue names of attached skills the person mentioned as `/short-name`, in
 * mention order. Only names in the agent's own index count: a mention can never
 * load a skill the agent does not have.
 */
export function mentionedSkillNames(
  text: string,
  index: readonly SkillIndexEntry[]
): readonly string[] {
  const byShortName = new Map(
    index.map((entry) => [entry.name.slice(entry.name.lastIndexOf(':') + 1), entry.name])
  );
  const found: string[] = [];
  for (const match of text.matchAll(MENTION)) {
    const name = byShortName.get(match[1] ?? '');
    if (name !== undefined && !found.includes(name)) found.push(name);
  }
  return found;
}

/**
 * The verified bodies of the mentioned skills, for THIS turn's volatile block
 * only (L2-3). Each read goes back to the trusted catalogue; a skill that is no
 * longer available, or that would break the per-turn body budget, is skipped.
 */
export async function loadMentionedSkills(
  provider: SkillContextProvider,
  request: SkillContextRequest,
  names: readonly string[]
): Promise<LoadedSkillContext | null> {
  const read = provider.readAttachedSkill?.bind(provider);
  if (read === undefined || names.length === 0) return null;
  const skills: LoadedSkillContext['skills'][number][] = [];
  let chars = 0;
  for (const name of names.slice(0, SKILL_LOADING_LIMITS.skills)) {
    const result = await read({ ...request, name });
    if (result.status !== 'available' || result.skill.id !== name) continue;
    if (chars + result.skill.body.length > SKILL_LOADING_LIMITS.totalBodyChars) continue;
    skills.push(result.skill);
    chars += result.skill.body.length;
  }
  const parsed = loadedSkillContextSchema.safeParse({ kind: 'verified-first-party', skills });
  return parsed.success ? parsed.data : null;
}
