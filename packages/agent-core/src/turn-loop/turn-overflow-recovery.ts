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
import { safeLogContext } from './safe-errors.js';
import { estimateMessageTokens } from './token-estimate.js';
import { buildCheckpoint } from './turn-checkpoint.js';
import type { RunAgentTurnInput, RunAgentTurnPorts, TurnCheckpoint } from './types.js';

/**
 * Recompact one step's surface after a provider-confirmed context overflow.
 *
 * The rebuild runs the overflow hooks, which bypass the threshold (the provider
 * has already said the request does not fit) and drop the retained tail to the
 * floor so the pass can force one useful reduction. The compacted surface is
 * then stored AS the new generation, in the same transaction that advances it:
 * the retry is a new durable attempt against a reset stream, and its input is
 * the compacted surface, so that is the checkpoint the store must hold. (It used
 * to store the old surface and keep the rebuild in memory, and every real
 * overflow's retry was refused as not matching its checkpoint.)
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
  // L2-4: ordinary compaction is off, so this is the ONLY path that rewrites a
  // surface mid-run. Say so every time, so a forced compaction is never mistaken
  // for policy.
  input.ports.logger.warn('context compaction forced by a provider overflow', {
    runId: input.checkpoint.runId,
    stepNumber: input.checkpoint.stepIndex,
    ...safeLogContext('context_compaction_forced'),
  });
  const current = input.checkpoint;
  const rebuilt = await buildCheckpoint({
    ports: input.ports,
    runId: current.runId,
    inputMessageId: input.turn.inputMessageId,
    // The store assigns the advanced revision and generation; these match them.
    revision: current.revision + 1,
    generation: current.generation + 1,
    stepIndex: current.stepIndex,
    provider: current.provider,
    instructions: current.instructions,
    runtimeContext: current.runtimeContext,
    toolDefinitionHash: current.toolDefinitionHash,
    maxOutputTokens: current.maxOutputTokens,
    maxSteps: current.maxSteps,
    messages: current.messages,
    steps: current.steps,
    uiMessages: current.uiMessages,
    availableToolNames: input.availableToolNames,
    hooks: input.hooks,
    capabilityEpoch: input.capabilityEpoch,
  });
  if (!rebuilt.ok) return null;
  const advanced = await input.ports.turnDurability.advanceGenerationAndReset({
    checkpoint: current,
    reason: 'retry',
    replacement: rebuilt.value,
  });
  await recordOverflowCompaction(input, current, advanced);
  return advanced;
}

/** L2-5: an overflow that really shrank the surface is logged as a forced compaction. */
async function recordOverflowCompaction(
  input: { readonly ports: RunAgentTurnPorts; readonly turn: RunAgentTurnInput },
  before: TurnCheckpoint,
  after: TurnCheckpoint
): Promise<void> {
  const tokensBefore = estimateMessageTokens(before.messages);
  const tokensAfter = estimateMessageTokens(after.messages);
  if (input.ports.compactionLog === undefined || tokensAfter >= tokensBefore) return;
  try {
    await input.ports.compactionLog.record({
      runId: before.runId,
      agentId: input.turn.agentId,
      ...(input.turn.taskId ? { taskId: input.turn.taskId } : {}),
      stepIndex: before.stepIndex,
      trigger: 'overflow',
      tokensBefore,
      tokensAfter,
    });
  } catch {
    input.ports.logger.warn('compaction log write failed', {
      ...safeLogContext('compaction_log_write_failed'),
    });
  }
}
