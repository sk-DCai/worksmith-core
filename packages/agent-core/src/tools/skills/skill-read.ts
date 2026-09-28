import { createHash } from 'node:crypto';
import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  SKILL_LOADING_LIMITS,
  skillDefinitionSchema,
} from '@worksmith/protocol';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import type { SkillCataloguePort, SkillCatalogueScope } from './catalogue-port.js';
import { hasSkillBodyInFull, reserveSkillRunCharacters } from './skill-run-budget.js';

const manifestRelativePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !/[\\:\p{Cc}]/u.test(path) &&
      path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'),
    'Path must name a file inside the skill manifest'
  );

// The path refine makes this schema validate at runtime, so it needs a stable
// identity or a resumed run's tool fingerprint would move on every restart.
// Change the identity whenever the accepted input changes.
export const skillReadInputSchema = registerToolSchemaSemanticIdentity(
  z
    .object({
      name: skillDefinitionSchema.shape.id.max(128),
      path: manifestRelativePath.optional(),
    })
    .strict(),
  'skill.read.input@v1'
);
export type SkillReadInput = z.infer<typeof skillReadInputSchema>;

export type SkillReadResult =
  | { readonly ok: true; readonly skill: LoadedSkillContext['skills'][number] }
  | {
      readonly ok: true;
      readonly file: {
        readonly skill: string;
        readonly path: string;
        readonly kind: 'text' | 'binary';
        readonly text?: string;
        readonly size: number;
        readonly sha256: string;
        readonly folderHash: string;
      };
    }
  | {
      readonly ok: true;
      readonly alreadyLoaded: {
        readonly skill: string;
        readonly version: string;
        readonly contentHash: string;
      };
      readonly message: string;
    }
  | { readonly ok: false; readonly reason: 'unavailable'; readonly message: string }
  | {
      readonly ok: false;
      readonly refused: 'over-budget';
      readonly skill: string;
      readonly reason: string;
      readonly budget: number;
      readonly loadedThisTurn: number;
    };

const unavailable = (): SkillReadResult => ({
  ok: false,
  reason: 'unavailable',
  message:
    'That skill is not available to this agent. Use an exact name from the attached skill index.',
});

const overBudget = (
  skill: string,
  budget: number,
  loadedThisTurn: number,
  reason: string
): SkillReadResult => ({
  ok: false,
  refused: 'over-budget',
  skill,
  reason,
  budget,
  loadedThisTurn,
});

/** A model names a manifest path; only the trusted catalogue selects and verifies its bytes. */
export async function readAttachedSkill(
  catalogue: SkillCataloguePort,
  scope: SkillCatalogueScope,
  input: unknown
): Promise<SkillReadResult> {
  const parsed = skillReadInputSchema.safeParse(input);
  if (!parsed.success) return unavailable();
  try {
    if (parsed.data.path !== undefined) {
      if (!catalogue.readAttachedFile) return unavailable();
      const result = await catalogue.readAttachedFile({
        ...scope,
        name: parsed.data.name,
        path: parsed.data.path,
      });
      if (result.status !== 'available') return unavailable();
      const { file } = result;
      if (
        file.path !== parsed.data.path ||
        !(file.bytes instanceof Uint8Array) ||
        file.size !== file.bytes.byteLength ||
        file.size > 1024 * 1024 ||
        !/^sha256:[a-f0-9]{64}$/u.test(file.sha256) ||
        !/^sha256:[a-f0-9]{64}$/u.test(file.folderHash) ||
        `sha256:${createHash('sha256').update(file.bytes).digest('hex')}` !== file.sha256
      )
        return unavailable();
      const metadata = {
        skill: parsed.data.name,
        path: file.path,
        size: file.size,
        sha256: file.sha256,
        folderHash: file.folderHash,
      };
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
        const hasBinaryControls = Array.from(text).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 && code !== 9 && code !== 10 && code !== 13;
        });
        if (!hasBinaryControls) {
          const budget = reserveSkillRunCharacters(scope, text.length);
          if (!budget.ok)
            return budget.reason === 'over-budget'
              ? overBudget(
                  parsed.data.name,
                  budget.budget,
                  budget.loadedThisTurn,
                  'The verified file exceeds the remaining skill text budget for this run.'
                )
              : unavailable();
          return { ok: true, file: { ...metadata, kind: 'text', text } };
        }
      } catch {
        // Non-UTF-8 files are binary metadata, never decoded into model text.
      }
      return reserveSkillRunCharacters(scope, 0).ok
        ? { ok: true, file: { ...metadata, kind: 'binary' } }
        : unavailable();
    }
    // No body cache: detach, disable and verification changes take effect on the next read.
    const result = await catalogue.readAttached({ ...scope, name: parsed.data.name });
    if (result.status !== 'available') return unavailable();
    const bodyTooLong =
      typeof result.skill.body === 'string' &&
      result.skill.body.length > SKILL_LOADING_LIMITS.bodyChars;
    const context = loadedSkillContextSchema.safeParse({
      kind: parsed.data.name.startsWith('pack:') ? 'verified-installed' : 'verified-first-party',
      skills: [
        bodyTooLong
          ? { ...result.skill, body: result.skill.body.slice(0, SKILL_LOADING_LIMITS.bodyChars) }
          : result.skill,
      ],
    });
    if (!context.success) return unavailable();
    if (context.data.skills[0]?.id !== parsed.data.name) return unavailable();
    if (bodyTooLong) {
      const observed = reserveSkillRunCharacters(scope, 0);
      return observed.ok
        ? overBudget(
            parsed.data.name,
            SKILL_LOADING_LIMITS.bodyChars,
            observed.loadedThisTurn,
            'The skill body exceeds the per-body instruction budget.'
          )
        : unavailable();
    }
    // A body this run already carries in full (a chosen or /mentioned skill) is not charged twice.
    if (hasSkillBodyInFull(scope, result.skill)) {
      const { id, version, contentHash } = result.skill;
      return {
        ok: true,
        alreadyLoaded: { skill: id, version, contentHash },
        message: `Skill ${id} is already in your instructions for this turn, in full. Follow it from there; its body is not sent again.`,
      };
    }
    const budget = reserveSkillRunCharacters(scope, result.skill.body.length);
    if (!budget.ok)
      return budget.reason === 'over-budget'
        ? overBudget(
            parsed.data.name,
            budget.budget,
            budget.loadedThisTurn,
            'The skill body exceeds the remaining skill text budget for this run.'
          )
        : unavailable();
    return { ok: true, skill: result.skill };
  } catch {
    // Filesystem details and catalogue internals are not model-facing failure text.
    return unavailable();
  }
}
