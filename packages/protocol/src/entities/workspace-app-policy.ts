import { z } from 'zod';
import { capabilityGrantsSchema } from './agent-key.js';

export const workspaceAppPolicySlugSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)
  .transform((slug) => slug.toLowerCase());
/**
 * One policy per toolkit, across every account and bot in this workspace.
 * It supplies defaults when a bot has no app key and caps the bot's existing
 * bucket/tool/scoped/standing policy: deny > ask > allow. A local deny remains
 * deny under workspace Ask; no local or standing allow defeats workspace Ask.
 * A person may approve one action under Ask. Block revokes pending approvals
 * and is checked again before effect reservation and vendor dispatch/retry.
 * Already dispatched calls finish; policy writes never rewrite per-bot grants.
 * null restores existing per-bot behavior. Clearing retains the version so a
 * stale writer cannot recreate an old policy after a clear (the ABA race).
 */
export const workspaceAppPolicySchema = z
  .object({
    toolkitSlug: workspaceAppPolicySlugSchema,
    capabilities: capabilityGrantsSchema.nullable(),
    version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type WorkspaceAppPolicy = z.infer<typeof workspaceAppPolicySchema>;
export const setWorkspaceAppPolicyRequestSchema = workspaceAppPolicySchema
  .omit({ version: true })
  .extend({
    expectedVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
