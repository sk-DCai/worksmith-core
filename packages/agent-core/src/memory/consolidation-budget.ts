// Anti-thrash cap on memory consolidation (implementation plan §3.2-13,
// §7 W0b item 13b; donor: hermes-agent@9162ea6 tools/memory_tool.py:159-198,
// `_MAX_CONSOLIDATION_FAILURES_PER_TURN = 3` at :163, reset-on-success at
// :703-706).
//
// THE FAILURE THIS EXISTS FOR. A memory write that cannot succeed does not fail
// once — it fails every time the same input is presented, and the surrounding
// machinery is built to retry: a promotion that fails leaves its evidence row
// uncurated so the next pass picks it up again. One structurally-broken row can
// therefore spend an entire curation pass (and then the next, and the next) on
// itself. Hermes hit exactly this and capped it; the cap is the whole idea.
//
// RESET ON SUCCESS, NOT ON COUNT. The budget is not "3 failures allowed, ever" —
// it is "3 failures with no progress in between". A pass that is genuinely
// working through a backlog and hits an occasional bad row must not be stopped;
// a pass making no progress must be. That distinction is the reason `record`
// takes the outcome rather than the caller keeping its own tally.
//
// Deliberately a tiny mutable object rather than a fold over an immutable count:
// the callers are loops that already own a cursor, and threading a counter
// through them would put the cap's arithmetic in three places instead of one.

/**
 * Consecutive failures a consolidation loop may take before it stops. Hermes'
 * number, kept: it is large enough that a transient store error does not abort a
 * pass and small enough that a permanently-broken row costs three attempts, not
 * a whole batch.
 */
export const MAX_CONSOLIDATION_FAILURES = 3;

export interface ConsolidationBudget {
  /**
   * True once the cap is reached with no intervening success. The caller stops
   * attempting further consolidations and leaves the remaining work for the next
   * pass — a failed memory side effect must never consume the whole batch.
   */
  isExhausted(): boolean;
  /** Record one attempt's outcome. A success resets the consecutive count to 0. */
  record(outcome: 'succeeded' | 'failed'): void;
  /** Consecutive failures since the last success — for logging and assertions. */
  consecutiveFailures(): number;
}

export function createConsolidationBudget(
  maxFailures: number = MAX_CONSOLIDATION_FAILURES
): ConsolidationBudget {
  // A non-positive cap would exhaust the budget before the first attempt and
  // silently disable consolidation entirely, which is the opposite of a guard.
  const cap = Number.isFinite(maxFailures) && maxFailures > 0 ? Math.floor(maxFailures) : 1;
  let consecutive = 0;
  return {
    isExhausted: () => consecutive >= cap,
    record: (outcome) => {
      consecutive = outcome === 'succeeded' ? 0 : consecutive + 1;
    },
    consecutiveFailures: () => consecutive,
  };
}
