import { type LoadedSkillContext, skillDefinitionSchema } from '@worksmith/protocol';
import { z } from 'zod';

/** The callable name is the canonical catalogue id, never a filesystem path. */
export const skillIndexEntrySchema = z
  .object({
    name: skillDefinitionSchema.shape.id.max(128),
    description: skillDefinitionSchema.shape.description
      .transform((description) =>
        description.length <= 300 ? description : `${description.slice(0, 299)}…`
      )
      .pipe(z.string().max(300)),
  })
  .strict();
export type SkillIndexEntry = z.infer<typeof skillIndexEntrySchema>;

export const skillIndexSchema = z
  .array(skillIndexEntrySchema)
  .refine((entries) => new Set(entries.map((entry) => entry.name)).size === entries.length);

/** Supplied by trusted composition; these fields are not skill.read arguments. */
export interface SkillCatalogueScope {
  readonly agentId: string;
  /** Trusted runtime run identity, supplied by the gate or turn preparation. */
  readonly runId?: string;
  readonly inventory: {
    readonly tools: readonly string[];
    readonly capabilities: readonly string[];
  };
}

export type SkillCatalogueRead =
  | { readonly status: 'available'; readonly skill: LoadedSkillContext['skills'][number] }
  | { readonly status: 'unavailable' };

export interface SkillCatalogueFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly sha256: string;
  readonly folderHash: string;
}

export type SkillCatalogueFileRead =
  | { readonly status: 'available'; readonly file: SkillCatalogueFile }
  /** Not attached, or the manifest lists no such file. */
  | { readonly status: 'unavailable' }
  /** Listed, and its bytes could not be read or no longer match their hash. */
  | { readonly status: 'unreadable' };

/** Recheck attachment, enablement, requirements and verified content on every read. */
export interface SkillCataloguePort {
  listAttached(scope: SkillCatalogueScope): Promise<readonly SkillIndexEntry[]>;
  readAttached(input: SkillCatalogueScope & { readonly name: string }): Promise<SkillCatalogueRead>;
  /** Optional until a trusted file-byte source is wired; absence refuses path reads. */
  readAttachedFile?(
    input: SkillCatalogueScope & { readonly name: string; readonly path: string }
  ): Promise<SkillCatalogueFileRead>;
}
