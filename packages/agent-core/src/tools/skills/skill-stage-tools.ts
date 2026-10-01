import { createHash } from 'node:crypto';
import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { SkillCataloguePort, SkillCatalogueScope } from './catalogue-port.js';
import {
  SKILL_STAGE_PERMISSION_KEY,
  SKILL_STAGE_TARGET,
  SKILL_STAGE_TOOL_NAME,
} from './permission-keys.js';
import { skillReadInputSchema } from './skill-read.js';

const scriptPath = z
  .string()
  .min(9)
  .max(512)
  .refine(
    (path) =>
      path.startsWith('scripts/') &&
      !/[\\:\p{Cc}]/u.test(path) &&
      path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
  );

// Stable identity for the same reason as skill.read's (the path refine).
export const skillStageInputSchema = registerToolSchemaSemanticIdentity(
  z.object({ name: skillReadInputSchema.shape.name, path: scriptPath }).strict(),
  'skill.stage.input@v1'
);

export interface SkillStageToolContext {
  readonly catalogue: SkillCataloguePort;
  readonly scope: () => SkillCatalogueScope;
  /** Trusted runner capability. It writes only to this job's scratch. */
  readonly stage: (input: {
    readonly name: string;
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
  }) => Promise<{ readonly scratchPath: string }>;
}

/** The name or path is not an attached, manifest-listed script. */
const unavailable = () => ({
  ok: false as const,
  reason: 'unavailable' as const,
  note: 'That script is not attached to this agent, or its skill’s manifest does not list it, so nothing was staged. Use a name from the attached skill index and a script path from that skill’s manifest.',
});

/**
 * The script is listed and failed before the runner was asked to copy it (it
 * would not read, or its bytes failed their check). TOOL-ERRORS-1: this shared
 * the sentence above, which named no cause and said nothing about trying again.
 */
const notStaged = () => ({
  ok: false as const,
  reason: 'stage_failed' as const,
  note: 'That script could not be staged just now, so nothing was copied. Try once more; if it fails again, carry on without it.',
});

/**
 * The runner was asked to copy and did not confirm it. The copy may have
 * landed (a close that failed after the sync), whole or not, and the runner
 * creates the file exclusively, so a second stage is refused (CX-1143 CWN1).
 */
const unconfirmed = () => ({
  ok: false as const,
  reason: 'stage_unconfirmed' as const,
  note: 'Staging that script could not be confirmed: a copy may already be in scratch, possibly incomplete, and staging it again will be refused. Do not run it or stage it again; carry on without it, or tell the person if the task needs it.',
});

/** The call's result, or null when it throws or rejects (its text is never read). */
async function settled<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch {
    return null;
  }
}

/** The catalogue selects bytes; the runner alone can create the scratch file. */
export function buildSkillStageTools(context: SkillStageToolContext): ToolSet {
  return {
    [SKILL_STAGE_TOOL_NAME]: attachGatedToolMetadata(
      tool({
        description:
          'Copy one attached, manifest-listed script into this job’s private scratch. Use the returned relative scratchPath with code.run; staging does not execute it.',
        inputSchema: skillStageInputSchema,
        async execute(raw) {
          const parsed = skillStageInputSchema.safeParse(raw);
          const readAttachedFile = context.catalogue.readAttachedFile?.bind(context.catalogue);
          if (!parsed.success || !readAttachedFile) return unavailable();
          const { name, path } = parsed.data;
          const read = await settled(() => readAttachedFile({ ...context.scope(), name, path }));
          if (read === null || read.status === 'unreadable') return notStaged();
          if (read.status !== 'available') return unavailable();
          const { file } = read;
          if (
            file.path !== path ||
            !(file.bytes instanceof Uint8Array) ||
            file.size !== file.bytes.byteLength ||
            file.size > 1024 * 1024 ||
            !/^sha256:[a-f0-9]{64}$/u.test(file.sha256) ||
            !/^sha256:[a-f0-9]{64}$/u.test(file.folderHash) ||
            `sha256:${createHash('sha256').update(file.bytes).digest('hex')}` !== file.sha256
          )
            return notStaged();
          // From here the runner may have written the file: a failure is unconfirmed.
          const staged = await settled(() =>
            context.stage({ name, path, bytes: file.bytes, sha256: file.sha256 })
          );
          const folder = name.slice(name.indexOf(':') + 1);
          if (staged === null || staged.scratchPath !== `skills/${folder}/${path}`)
            return unconfirmed();
          return {
            ok: true as const,
            scratchPath: staged.scratchPath,
            sha256: file.sha256,
            folderHash: file.folderHash,
          };
        },
      }),
      {
        permissionKey: SKILL_STAGE_PERMISSION_KEY,
        riskProfile: 'medium',
        targetKind: 'capability',
        summarize: (raw) => {
          const parsed = skillStageInputSchema.safeParse(raw);
          return {
            question: 'Stage an attached skill script in this job’s private workspace?',
            redactedArgs: parsed.success ? { name: parsed.data.name, path: parsed.data.path } : {},
            riskProfile: 'medium',
            target: SKILL_STAGE_TARGET,
          };
        },
      }
    ),
  };
}
