/**
 * Per-run doom-loop breaker (W3 §D10). Tracks the last three tool observations
 * and reports true when all three are identical (same tool name and identical
 * input hash) — the caller then force-asks a `doom_loop` permission instead of
 * letting the model spin on the same call.
 *
 * State is per instance and in-memory only; there is no table and no
 * cross-crash persistence.
 */

const DOOM_LOOP_WINDOW = 3;

interface Observation {
  readonly toolName: string;
  readonly inputHash: string;
}

export class DoomLoopTracker {
  /** Ring of the most recent observations, oldest first, capped at the window. */
  private recent: readonly Observation[] = [];

  /**
   * Record an observation and report whether the last {@link DOOM_LOOP_WINDOW}
   * observations (including this one) are all identical.
   */
  observe(toolName: string, inputHash: string): boolean {
    const next = [...this.recent, { toolName, inputHash }].slice(-DOOM_LOOP_WINDOW);
    this.recent = next;

    if (next.length < DOOM_LOOP_WINDOW) return false;

    const [first, ...rest] = next;
    if (first === undefined) return false;
    return rest.every(
      (entry) => entry.toolName === first.toolName && entry.inputHash === first.inputHash
    );
  }
}
