import { z } from 'zod';

export const boundaryDetectionInputSchema = z
  .object({
    promptText: z.string().max(65_536),
    hasOpenTask: z.boolean(),
  })
  .strict();

export type BoundaryAction = 'same_task' | 'new_task';
export interface BoundaryDecision {
  readonly action: BoundaryAction;
  readonly explicitNewTask: boolean;
  readonly hadOpenTask: boolean;
}

const explicitNewTask = /^(?:new task\b|start (?:a )?new\b|switch to\b)/iu;

/** Cheap deterministic boundary policy. Uncertainty stays on the same task. */
export function detectTaskBoundary(
  input: z.input<typeof boundaryDetectionInputSchema>
): BoundaryDecision {
  const parsed = boundaryDetectionInputSchema.parse(input);
  const explicit = explicitNewTask.test(parsed.promptText.trim());
  return {
    action: !parsed.hasOpenTask || explicit ? 'new_task' : 'same_task',
    explicitNewTask: explicit,
    hadOpenTask: parsed.hasOpenTask,
  };
}
