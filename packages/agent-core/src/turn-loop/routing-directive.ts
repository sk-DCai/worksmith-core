import type { UserContent } from 'ai';
import { z } from 'zod';

/**
 * L1-1: the trusted routing directive a composer message may carry into its run.
 *
 * Admission decides it (never the renderer, never the model) and freezes it in
 * the run's start snapshot, so every resume re-derives the same directive:
 *
 * - `routingHint` is appended to the newest user message only, as its own text
 *   part after the person's words, never to the stable instructions.
 * - `firstStepTool` forces that tool on the FIRST model step only. "First" is
 *   read from the checkpoint: while no model step is sealed, a crashed dispatch
 *   re-applies it (the model has not answered yet); once a step is sealed, an
 *   approval resume and every later step never see it.
 */
export const routingDirectiveInputShape = {
  routingHint: z.string().min(1).max(2_000).optional(),
  firstStepTool: z.literal('start_task').optional(),
};

/** The step-runner side of the directive: the tool this dispatch must call. */
export interface ForcedToolStep {
  readonly forcedToolName?: string;
}

/** The newest user message plus the hint as a trailing text part. */
export function withRoutingHint(content: UserContent, hint: string | undefined): UserContent {
  if (hint === undefined) return content;
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
  return [...parts, { type: 'text', text: hint }];
}

/** `forcedToolName` for a dispatch, or nothing once the first step is sealed. */
export function forcedToolForDispatch(input: {
  readonly firstStepTool: string | undefined;
  readonly sealedModelSteps: number;
  readonly resuming: boolean;
}): ForcedToolStep {
  return input.firstStepTool !== undefined && input.sealedModelSteps === 0 && !input.resuming
    ? { forcedToolName: input.firstStepTool }
    : {};
}
