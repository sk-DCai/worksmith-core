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
import { hasSkillBodyInFull, reserveSkillReadCharacters } from './skill-run-budget.js';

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
  | { readonly ok: false; readonly reason: 'unavailable' | 'read_failed'; readonly message: string }
  | {
      readonly ok: false;
      readonly refused: 'over-budget';
      readonly skill: string;
      /** The manifest file refused; absent for a body read. */
      readonly path?: string;
      /** Characters the refused text would have cost. */
      readonly size: number;
      readonly reason: string;
      readonly budget: number;
      readonly loadedThisTurn: number;
      /** The plain next step for the model. */
      readonly message: string;
    };

/** The name, or the file under it, is not one this agent may read. */
const unavailable = (path?: string): SkillReadResult => ({
  ok: false,
  reason: 'unavailable',
  message:
    path === undefined
      ? 'That skill is not available to this agent. Use an exact name from the attached skill index.'
      : "That skill is not attached to this agent, or its manifest lists no such file. Use a name from the attached skill index and a path from that skill's manifest.",
});

/**
 * The name and path were fine and the read itself failed (a catalogue error,
 * bytes that no longer match their hash). TOOL-ERRORS-1: this used to say the
 * skill was not available, so the model hunted for another name.
 */
const notRead = (): SkillReadResult => ({
  ok: false,
  reason: 'read_failed',
  message:
    'That skill could not be read just now, so nothing was loaded. Try once more; if it fails again, carry on without it.',
});

const characters = (count: number) => count.toLocaleString('en-GB');

interface Refusal {
  readonly skill: string;
  readonly path?: string;
  readonly size: number;
  readonly budget: number;
  readonly loadedThisTurn: number;
  readonly reason: string;
}

/** One file or body larger than a single read may return; nothing is charged. */
const tooLargeForOneRead = (refusal: Refusal): SkillReadResult => ({
  ok: false,
  refused: 'over-budget',
  ...refusal,
  message:
    refusal.path === undefined
      ? `The body of ${refusal.skill} is ${characters(refusal.size)} characters, over the ${characters(refusal.budget)}-character limit for one skill body. Carry on without it, using what you have already read.`
      : `${refusal.path} is ${characters(refusal.size)} characters, over the ${characters(refusal.budget)}-character limit for one read. If it is a script, stage it with skill.stage and run it; otherwise carry on with what you have already read.`,
});

/** The run's on-demand skill text is spent; what it already read stays usable. */
const overRunBudget = (refusal: Refusal): SkillReadResult => ({
  ok: false,
  refused: 'over-budget',
  ...refusal,
  message: `This run has already read ${characters(refusal.loadedThisTurn)} of ${characters(refusal.budget)} characters of skill text. Use what is already loaded; do not retry this read in this run.`,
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
      if (!catalogue.readAttachedFile) return unavailable(parsed.data.path);
      const result = await catalogue.readAttachedFile({
        ...scope,
        name: parsed.data.name,
        path: parsed.data.path,
      });
      if (result.status === 'unreadable') return notRead();
      if (result.status !== 'available') return unavailable(parsed.data.path);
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
        return notRead();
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
          const refusal = { skill: parsed.data.name, path: file.path, size: text.length };
          if (text.length > SKILL_LOADING_LIMITS.fragmentChars) {
            const observed = reserveSkillReadCharacters(scope, 0);
            return observed.ok
              ? tooLargeForOneRead({
                  ...refusal,
                  budget: SKILL_LOADING_LIMITS.fragmentChars,
                  loadedThisTurn: observed.loadedThisTurn,
                  reason: 'The verified file is larger than one skill read may return.',
                })
              : notRead();
          }
          const budget = reserveSkillReadCharacters(scope, text.length);
          if (!budget.ok)
            return budget.reason === 'over-budget'
              ? overRunBudget({
                  ...refusal,
                  budget: budget.budget,
                  loadedThisTurn: budget.loadedThisTurn,
                  reason: 'The verified file exceeds the remaining skill text budget for this run.',
                })
              : notRead();
          return { ok: true, file: { ...metadata, kind: 'text', text } };
        }
      } catch {
        // Non-UTF-8 files are binary metadata, never decoded into model text.
      }
      return reserveSkillReadCharacters(scope, 0).ok
        ? { ok: true, file: { ...metadata, kind: 'binary' } }
        : notRead();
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
    if (!context.success) return notRead();
    if (context.data.skills[0]?.id !== parsed.data.name) return notRead();
    if (bodyTooLong) {
      const observed = reserveSkillReadCharacters(scope, 0);
      return observed.ok
        ? tooLargeForOneRead({
            skill: parsed.data.name,
            size: result.skill.body.length,
            budget: SKILL_LOADING_LIMITS.bodyChars,
            loadedThisTurn: observed.loadedThisTurn,
            reason: 'The skill body exceeds the per-body instruction budget.',
          })
        : notRead();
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
    const budget = reserveSkillReadCharacters(scope, result.skill.body.length);
    if (!budget.ok)
      return budget.reason === 'over-budget'
        ? overRunBudget({
            skill: parsed.data.name,
            size: result.skill.body.length,
            budget: budget.budget,
            loadedThisTurn: budget.loadedThisTurn,
            reason: 'The skill body exceeds the remaining skill text budget for this run.',
          })
        : notRead();
    return { ok: true, skill: result.skill };
  } catch {
    // Filesystem details and catalogue internals are not model-facing failure text.
    return notRead();
  }
}
