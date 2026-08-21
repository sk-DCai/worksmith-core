// The overflow arm's recovery step (plan §3.2-6b).
//
// Its own module because it is the one place in the turn loop that REBUILDS a
// step's surface rather than advancing past it, and because the thing it must
// NOT do is easy to lose inside the dispatch loop: it does not decide whether to
// retry. It produces a smaller checkpoint or it does not; the caller reads the
// monotonic `replaceGeneration` and decides. "The rebuild succeeded" and "the
// context got smaller" are different claims, and only the second one may
// authorize another billed dispatch.

import type { AssembleContextHooks } from '../capability-boundary/context-hooks.js';
import type { CapabilityEpoch } from './capability-epoch.js';
import { buildCheckpoint } from './turn-checkpoint.js';
import type { RunAgentTurnInput, RunAgentTurnPorts, TurnCheckpoint } from './types.js';

/**
 * Recompact one step's surface after a provider-confirmed context overflow.
 *
 * The generation is advanced FIRST, exactly as the backoff arm does: the retry
 * is a new durable attempt against a reset stream, not a second try at the one
 * that failed. The rebuild then runs the overflow hooks, which bypass the
 * threshold (the provider has already said the request does not fit) and drop
 * the retained tail to the floor so the pass can force one useful reduction.
 *
 * Returns the smaller checkpoint, or `null` when the rebuild itself failed.
 * WHETHER IT ACTUALLY SHRANK IS NOT DECIDED HERE — the caller reads
 * `replaceGeneration`, because "the rebuild succeeded" and "the context got
 * smaller" are different claims and only the second one authorizes a retry.
 */
export async function compactForOverflow(input: {
  readonly ports: RunAgentTurnPorts;
  readonly turn: RunAgentTurnInput;
  readonly checkpoint: TurnCheckpoint;
  readonly hooks: AssembleContextHooks;
  readonly capabilityEpoch: CapabilityEpoch;
  readonly availableToolNames: readonly string[];
}): Promise<TurnCheckpoint | null> {
  const advanced = await input.ports.turnDurability.advanceGenerationAndReset({
    checkpoint: input.checkpoint,
    reason: 'retry',
  });
  const rebuilt = await buildCheckpoint({
    ports: input.ports,
    runId: advanced.runId,
    inputMessageId: input.turn.inputMessageId,
    revision: advanced.revision + 1,
    generation: advanced.generation,
    stepIndex: advanced.stepIndex,
    provider: advanced.provider,
    instructions: advanced.instructions,
    runtimeContext: advanced.runtimeContext,
    toolDefinitionHash: advanced.toolDefinitionHash,
    maxOutputTokens: advanced.maxOutputTokens,
    maxSteps: advanced.maxSteps,
    messages: advanced.messages,
    steps: advanced.steps,
    uiMessages: advanced.uiMessages,
    availableToolNames: input.availableToolNames,
    hooks: input.hooks,
    capabilityEpoch: input.capabilityEpoch,
  });
  return rebuilt.ok ? rebuilt.value : null;
}
