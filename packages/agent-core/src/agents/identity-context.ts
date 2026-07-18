// Provenance: ported from revsmith employees/identity-context.ts; employee renamed to agent.
import { z } from 'zod';

const NonEmptyStringSchema = z.string().min(1);

export const RuntimeIdentityContextSchema = z
  .object({
    agentId: NonEmptyStringSchema,
    userId: NonEmptyStringSchema,
    conversationId: NonEmptyStringSchema.optional(),
    taskId: NonEmptyStringSchema.optional(),
  })
  .strict();

export type RuntimeIdentityContext = z.infer<typeof RuntimeIdentityContextSchema>;

export interface BuildRuntimeIdentityContextInput {
  readonly agentId: string;
  readonly userId?: string | null;
  readonly conversationId?: string | null;
  readonly taskId?: string | null;
}

function presentString(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function buildRuntimeIdentityContext(
  input: BuildRuntimeIdentityContextInput
): RuntimeIdentityContext {
  const userId = presentString(input.userId) ?? input.agentId;
  const conversationId = presentString(input.conversationId);
  const taskId = presentString(input.taskId);
  return Object.freeze(
    RuntimeIdentityContextSchema.parse({
      agentId: input.agentId,
      userId,
      ...(conversationId ? { conversationId } : {}),
      ...(taskId ? { taskId } : {}),
    })
  );
}
