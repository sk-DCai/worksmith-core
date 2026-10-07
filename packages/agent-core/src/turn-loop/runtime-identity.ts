// Provenance: ported from revsmith turn-loop/runtime-identity.ts; employee renamed to agent and AI SDK v7 runtimeContext replaces experimental_context.
export {
  type BuildRuntimeIdentityContextInput,
  buildRuntimeIdentityContext,
  type RuntimeIdentityContext,
  RuntimeIdentityContextSchema,
} from '../agents/identity-context.js';

import type { RuntimeIdentityContext } from '../agents/identity-context.js';

export function runtimeIdentityFromContext(value: unknown): Partial<RuntimeIdentityContext> {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    ['agentId', 'userId', 'conversationId', 'taskId']
      .map((key) => [key, record[key]] as const)
      .filter(
        (entry): entry is readonly [string, string] =>
          typeof entry[1] === 'string' && entry[1].length > 0
      )
  );
}
