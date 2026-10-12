import { z } from 'zod';
import { contentHashSchema, idSchema, installScopeSchema, isoTimestampSchema } from './common.js';

/**
 * A plugin install is either an enabled Composio toolkit or an MCP server
 * (ARCHITECTURE.md §9). MCP installs are pinned by content hash.
 */
export const pluginKindSchema = z.enum(['composio', 'mcp']);
export type PluginKind = z.infer<typeof pluginKindSchema>;

export const pluginInstallSchema = z.object({
  id: idSchema,
  kind: pluginKindSchema,
  /** Toolkit slug (Composio) or server name (MCP). */
  name: z.string().min(1),
  scope: installScopeSchema,
  /** Tool names scoped in for this install. */
  enabledTools: z.array(z.string()).default([]),
  /** Pinned content hash for MCP installs; null for Composio toolkits. */
  contentHash: contentHashSchema.nullable(),
  installedAt: isoTimestampSchema,
});

export type PluginInstall = z.infer<typeof pluginInstallSchema>;
