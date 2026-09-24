import { z } from 'zod';
import { runtimeIdSchema } from '../runtime/limits.js';
import { strictArtifactRefSchema } from './artifact-ref.js';
import { isoTimestampSchema, nonnegativeSafeIntegerSchema } from './common.js';

/** Read projection of trusted desktop provisioning; never accepts a renderer-supplied root. */
export const agentWorkspaceSchema = z
  .object({
    schemaVersion: z.literal(1),
    workspaceId: runtimeIdSchema,
    profileId: runtimeIdSchema,
    agentId: runtimeIdSchema,
    /** Host-resolved work data, separate from credentials and the application database. */
    rootPath: z.string().min(1).max(4_096),
    /** Omitted until a trusted store owns a durable monotonic access revision. */
    accessRevision: nonnegativeSafeIntegerSchema.optional(),
    state: z.enum(['ready', 'unavailable']),
  })
  .strict();
export type AgentWorkspace = z.infer<typeof agentWorkspaceSchema>;

/** References existing folder_grants; does not mint new grants. */
export const taskWorkspaceScopeSchema = z
  .object({
    workspaceId: runtimeIdSchema,
    agentId: runtimeIdSchema,
    taskId: runtimeIdSchema,
    runId: runtimeIdSchema,
    chatScopeId: runtimeIdSchema,
    /** Omitted until a trusted store owns a durable monotonic access revision. */
    accessRevision: nonnegativeSafeIntegerSchema.optional(),
    folderGrantIds: z.array(runtimeIdSchema).max(128),
  })
  .strict();
export type TaskWorkspaceScope = z.infer<typeof taskWorkspaceScopeSchema>;

/** Reuse the real artifact metadata; no duplicate output-path or file-identity vocabulary. */
export const taskOutputManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    agentId: runtimeIdSchema,
    taskId: runtimeIdSchema,
    runId: runtimeIdSchema,
    chatScopeId: runtimeIdSchema,
    /** Empty outputs are valid for text-only work. This manifest does not declare task success. */
    outputs: z.array(strictArtifactRefSchema).max(128),
    updatedAt: isoTimestampSchema,
  })
  .strict()
  .superRefine((manifest, context) => {
    const ids = new Set<string>();
    manifest.outputs.forEach((output, index) => {
      if (output.taskId !== manifest.taskId)
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['outputs', index, 'taskId'],
          message: 'Output must belong to the manifest task',
        });
      if (ids.has(output.id))
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['outputs', index, 'id'],
          message: 'Duplicate output ID',
        });
      ids.add(output.id);
    });
  });
export type TaskOutputManifest = z.infer<typeof taskOutputManifestSchema>;
