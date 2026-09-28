import { supportsForcedToolChoice } from '@worksmith/protocol';
import type { ModelMessage, UserContent } from 'ai';
import { withVolatileSection } from '../prompts/volatile-context.js';
import { isRelayedMessage } from './relayed-messages.js';
import type { ForcedToolStep } from './routing-directive-shape.js';
import { modelStepCount } from './tool-step-outcome.js';
import type { StepSnapshot } from './types.js';

/**
 * L1-1: the trusted routing directive a composer message may carry into its run.
 *
 * Admission decides it (never the renderer, never the model) and freezes it in
 * the run's start snapshot, so every resume re-derives the same directive. It
 * is applied to the FIRST model step's dispatches, read from the checkpoint:
 * while no model step is sealed, a retried or crashed dispatch gets it again
 * (the model has not answered yet).
 *
 * - `routingHint` is added as the last section of this turn's
 *   <WORKSMITH_TURN_CONTEXT> block (L2-3). When step 0 seals, the messages it
 *   was dispatched with are what the checkpoint keeps ({@link sealedMessages}),
 *   so the hint stays in the turn's history for every later step, resume and
 *   mid-run compaction (#460 F2). History only grows at the end (L2-4): Claude
 *   Opus 5.5 binds each replayed thinking block to the exact messages before
 *   it, and deleting the hint after step 0 edited the message under step 0's
 *   thinking (a 400 on an enforced account, a cache miss on any other). The
 *   next turn's history drops the whole block, hint included, as before.
 * - `firstStepTool` forces that tool on the first step only.
 *
 * Neither applies when the newest user message is one the main chat relayed
 * (L1-4): the directive was decided for the person's own message, not for it.
 */
/** The messages and forced tool for one dispatch of a (possibly routed) turn. */
export function routedDispatch(
  turn: { readonly routingHint?: string; readonly firstStepTool?: string },
  checkpoint: {
    readonly messages: readonly ModelMessage[];
    readonly steps: readonly StepSnapshot[];
  },
  resuming: boolean
): ForcedToolStep & { readonly messages: readonly ModelMessage[] } {
  const { messages } = checkpoint;
  if (resuming || modelStepCount(checkpoint.steps) > 0) return { messages };
  const hint = turn.routingHint;
  const newest = messages.findLastIndex((message) => message.role === 'user');
  const relayed = messages[newest];
  if (relayed !== undefined && isRelayedMessage(relayed)) return { messages };
  return {
    messages:
      hint === undefined || newest < 0
        ? messages
        : messages.map((message, index) =>
            index === newest && message.role === 'user'
              ? { ...message, content: withVolatileSection(message.content as UserContent, hint) }
              : message
          ),
    ...(turn.firstStepTool === undefined ? {} : { forcedToolName: turn.firstStepTool }),
  };
}

/** The SDK `toolChoice` for a forced step; a tool the step cannot offer is never forced. */
export function forcedToolChoice(
  input: ForcedToolStep & {
    readonly activeTools: readonly string[];
    readonly provider: { readonly providerId: string; readonly modelId: string };
  }
) {
  if (input.forcedToolName === undefined || !input.activeTools.includes(input.forcedToolName)) {
    return {};
  }
  // M-1: a model that rejects a forced choice (Claude Opus 5.5) runs this step
  // on 'auto'; the routing hint in its turn context already names the tool.
  return supportsForcedToolChoice(input.provider)
    ? { toolChoice: { type: 'tool' as const, toolName: input.forcedToolName } }
    : { toolChoice: 'auto' as const };
}

/**
 * The checkpoint messages a completed step seals: the messages it was
 * dispatched with, then its response, so the next step's request starts with
 * this one's byte for byte (#460 F2).
 */
export function sealedMessages(
  turn: Parameters<typeof routedDispatch>[0],
  checkpoint: Parameters<typeof routedDispatch>[1],
  step: { readonly responseMessages: readonly ModelMessage[] },
  resumeUiMessage: object | undefined
): ModelMessage[] {
  return [
    ...routedDispatch(turn, checkpoint, resumeUiMessage !== undefined).messages,
    ...step.responseMessages,
  ];
}
