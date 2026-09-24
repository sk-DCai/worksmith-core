import { safeLogContext } from './safe-errors.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from './types.js';

/**
 * The text the PERSON wrote in this run's input, or `null` when the input was
 * written by someone else. It is the only text allowed to teach durable memory
 * (S-1). Three places read it: the inline `Remember:` write
 * (`turn-finalization.ts`), the "User said" evidence curation promotes from
 * (`turn-preparation.ts`), and the "this will be saved" disclosure the prompt
 * builder shows the model.
 *
 * WHY BY ORIGIN, NOT BY STRIPPING WRAPPERS. A delivered A2A message, a
 * delegated task's instructions, an event trigger and an agent-created routine
 * all arrive as a run's input, and only the first has a wrapper to strip. The
 * teach grammar is line-anchored, so any `Remember:` line inside such an input
 * reads exactly like the person teaching. The run's trusted origin says who
 * wrote the input, for every producer at once, including ones added later.
 *
 * Only `user` counts. Every other origin, and an origin that can't be read,
 * is not the person (fail closed). With no port (hermetic compositions only;
 * production names every port) the input is treated as the person's, as
 * before.
 */
export function personAuthoredPrompt(
  turn: RunAgentTurnInput,
  ports: Pick<RunAgentTurnPorts, 'runOrigin' | 'logger'>
): string | null {
  if (ports.runOrigin === undefined) return turn.prompt;
  try {
    return ports.runOrigin.originOf(turn.agentRunId) === 'user' ? turn.prompt : null;
  } catch {
    ports.logger.warn('runOrigin.originOf failed', {
      runId: turn.agentRunId,
      ...safeLogContext('run_origin_unreadable'),
    });
    return null;
  }
}
