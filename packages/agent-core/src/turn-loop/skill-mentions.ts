import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  SKILL_LOADING_LIMITS,
  SKILL_REFUSAL_FRAGMENT_PREFIX,
} from '@worksmith/protocol';
import { buildVerifiedSkillContextFragment } from '../prompts/fragment-builders.js';
import type { SkillIndexEntry } from '../tools/skills/catalogue-port.js';
import { hasSkillBodyInFull, reserveSkillRunCharacters } from '../tools/skills/skill-run-budget.js';
import type { SkillContextProvider, SkillContextRequest } from './skill-context-port.js';

// The composer inserts a skill as `/short-name ` (trigger-menu-model.ts `skillCommandId`).
const MENTION = /(?:^|\s)\/([a-z0-9][a-z0-9-]*)(?=$|[\s.,;:!?)])/gu;

export interface MentionedSkillLoad {
  readonly context: LoadedSkillContext | null;
  readonly sections: readonly { readonly name: string; readonly text: string }[];
  readonly refusals: readonly string[];
}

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
 * longer available gets a model-visible refusal in the volatile section.
 */
export async function loadMentionedSkills(
  provider: SkillContextProvider,
  request: SkillContextRequest,
  names: readonly string[]
): Promise<MentionedSkillLoad> {
  const read = provider.readAttachedSkill?.bind(provider);
  if (names.length === 0) return { context: null, sections: [], refusals: [] };
  const skills: LoadedSkillContext['skills'][number][] = [];
  const sections: { name: string; text: string }[] = [];
  const refusals: string[] = [];
  const refuse = (name: string, reason: string) => {
    const text = `Skill ${name} was NOT loaded: ${reason}`;
    refusals.push(text);
    sections.push({ name: `${SKILL_REFUSAL_FRAGMENT_PREFIX}${name}`, text });
  };
  for (const name of names) {
    let result: Awaited<ReturnType<NonNullable<typeof read>>> | undefined;
    try {
      result = await read?.({ ...request, name });
    } catch {
      // Catalogue errors carry private details; the refusal stays generic.
    }
    if (result?.status !== 'available' || result.skill?.id !== name) {
      refuse(name, 'the skill is unavailable to this agent.');
      continue;
    }
    if (typeof result.skill.body !== 'string') {
      refuse(name, 'the skill failed verification.');
      continue;
    }
    if (result.skill.body.length > SKILL_LOADING_LIMITS.bodyChars) {
      refuse(name, 'the skill body exceeds the per-body instruction budget.');
      continue;
    }
    const kind = [...skills, result.skill].some((skill) => skill.id.startsWith('pack:'))
      ? 'verified-installed'
      : 'verified-first-party';
    const candidate = loadedSkillContextSchema.safeParse({
      kind,
      skills: [...skills, result.skill],
    });
    if (!candidate.success) {
      if (loadedSkillContextSchema.safeParse({ kind, skills: [result.skill] }).success)
        refuse(name, 'the remaining skill text budget for this run is too small.');
      else refuse(name, 'the skill failed verification.');
      continue;
    }
    if (buildVerifiedSkillContextFragment(candidate.data) === null) {
      refuse(name, 'the volatile skill instruction section is full.');
      continue;
    }
    // A resume re-prepares the turn: a body this run already holds in full is not charged again.
    const charge = hasSkillBodyInFull(request, result.skill) ? 0 : result.skill.body.length;
    const budget = reserveSkillRunCharacters(request, charge, result.skill);
    if (!budget.ok) {
      refuse(
        name,
        budget.reason === 'over-budget'
          ? 'the remaining skill text budget for this run is too small.'
          : 'the trusted run identity is unavailable.'
      );
      continue;
    }
    skills.push(result.skill);
    sections.push({
      name: `volatile:skill:${name}`,
      text: `Skill ${name} · version ${result.skill.version} · ${result.skill.contentHash}\n${result.skill.body}`,
    });
  }
  const parsed = loadedSkillContextSchema.safeParse({
    kind: skills.some((skill) => skill.id.startsWith('pack:'))
      ? 'verified-installed'
      : 'verified-first-party',
    skills,
  });
  return { context: parsed.success ? parsed.data : null, sections, refusals };
}
