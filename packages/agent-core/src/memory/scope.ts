// Provenance: ported from revsmith memory/scope.ts; org tenancy removed and employee renamed to agent.
import { z } from 'zod';

const IdSchema = z.string().min(1);

export const MemoryScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: IdSchema }).strict(),
  z.object({ kind: z.literal('agent'), agentId: IdSchema }).strict(),
  z.object({ kind: z.literal('project'), projectId: IdSchema }).strict(),
  z.object({ kind: z.literal('conversation'), conversationId: IdSchema }).strict(),
  z.object({ kind: z.literal('task'), taskId: IdSchema }).strict(),
]);

export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export function memoryNamespace(scope: MemoryScope): string {
  switch (scope.kind) {
    case 'user':
      return `user:${scope.userId}`;
    case 'agent':
      return `agent:${scope.agentId}`;
    case 'project':
      return `project:${scope.projectId}`;
    case 'conversation':
      return `conversation:${scope.conversationId}`;
    case 'task':
      return `task:${scope.taskId}`;
  }
}
