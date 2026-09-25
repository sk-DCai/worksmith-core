import { z } from 'zod';

/**
 * L1-1: the routing directive's shape on the turn input and the step input.
 * Kept apart from routing-directive.ts so types.ts can use it without a cycle;
 * the behaviour (what a dispatch gets, and when) lives there.
 */
export const routingDirectiveInputShape = {
  routingHint: z.string().min(1).max(2_000).optional(),
  firstStepTool: z.literal('start_task').optional(),
};

/** The step-runner side of the directive: the tool this dispatch must call. */
export interface ForcedToolStep {
  readonly forcedToolName?: string;
}
