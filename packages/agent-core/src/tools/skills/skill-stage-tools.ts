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
 * The script is listed and staging it failed. TOOL-ERRORS-1: this shared the
 * sentence above, which named no cause and said nothing about trying again.
 */
const notStaged = () => ({
  ok: false as const,
  reason: 'stage_failed' as const,
  note: 'That script could not be staged just now, so nothing was copied. Try once more; if it fails again, carry on without it.',
});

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
          if (!parsed.success || !context.catalogue.readAttachedFile) return unavailable();
          const { name, path } = parsed.data;
          try {
            const read = await context.catalogue.readAttachedFile({
              ...context.scope(),
              name,
              path,
            });
            if (read.status === 'unreadable') return notStaged();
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
            const staged = await context.stage({
              name,
              path,
              bytes: file.bytes,
              sha256: file.sha256,
            });
            const folder = name.slice(name.indexOf(':') + 1);
            if (staged.scratchPath !== `skills/${folder}/${path}`) return notStaged();
            return {
              ok: true as const,
              scratchPath: staged.scratchPath,
              sha256: file.sha256,
              folderHash: file.folderHash,
            };
          } catch {
            return notStaged();
          }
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
