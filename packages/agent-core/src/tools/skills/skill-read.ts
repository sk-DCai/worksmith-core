import { createHash } from 'node:crypto';
import {
  type LoadedSkillContext,
  loadedSkillContextSchema,
  SKILL_LOADING_LIMITS,
  skillDefinitionSchema,
} from '@worksmith/protocol';
import { z } from 'zod';
import type { SkillCataloguePort, SkillCatalogueScope } from './catalogue-port.js';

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

export const skillReadInputSchema = z
  .object({ name: skillDefinitionSchema.shape.id.max(128), path: manifestRelativePath.optional() })
  .strict();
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
          if (text.length > SKILL_LOADING_LIMITS.bodyChars)
            return {
              ok: false,
              refused: 'over-budget',
              skill: parsed.data.name,
              reason: 'The verified file exceeds the per-file instruction budget.',
              budget: SKILL_LOADING_LIMITS.bodyChars,
              loadedThisTurn: 0,
            };
          return { ok: true, file: { ...metadata, kind: 'text', text } };
        }
      } catch {
        // Non-UTF-8 files are binary metadata, never decoded into model text.
      }
      return { ok: true, file: { ...metadata, kind: 'binary' } };
    }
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
