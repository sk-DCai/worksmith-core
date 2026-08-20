/**
 * The one deadline primitive (plan §7 W0b item 11; §3.2 "guards").
 *
 * Ported from hermes-agent@9162ea6 `agent/deadline.py` (544 lines → ~100 here):
 * the module docstring's thesis at :1-30, `clamp_timeout` at :141-166,
 * `resolve_timeout` at :199-249, `DeadlineExpired` at :104-117. Their finding is
 * that the tree had grown SIX site-local timeout mechanisms, each built for one
 * incident and none shared, so every new stall report grew the list by one. This
 * module is the shared foundation before we grow our third: today the repo has
 * the model-stream watchdog (`ai-sdk-model-step-runner.ts`) and the shell
 * command wall clock (`tools/shell/command-policy.ts`), and W7's routines and
 * MCP handlers are about to want their own.
 *
 * Two invariants carried over verbatim, because they are what the donor's
 * incidents were about:
 *
 * - A timeout produced here is OUR deadline, never the provider's. It is
 *   reified as {@link DeadlineExpiredError} so error classification cannot
 *   misattribute it to a transport timeout (donor :55-59, the #59549 / #80323
 *   misattribution class) — the same distinction `ModelDispatchError` already
 *   draws for dispatch certainty.
 * - An oversized value must be clamped at the SHARED boundary, not at each call
 *   site. The donor's hazard was `time_t` overflow inside macOS wait primitives;
 *   ours is the identical bug one runtime over — a `setTimeout` delay above
 *   2^31-1 ms silently wraps and the timer fires IMMEDIATELY, so a deadline
 *   somebody meant to disable by setting it enormous instead cancels the work at
 *   once. Clamping fixes that class once, for every consumer.
 *
 * Config resolution deliberately does NOT read `process.env` here: agent-core is
 * a library over typed contracts, so the host resolves its own sources and hands
 * them in, in the donor's precedence order (config > legacy env > default).
 */

/**
 * The largest delay a timer can carry (2^31-1 ms, ~24.9 days). Anything above it
 * wraps and fires immediately.
 */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

/**
 * Normalize a timeout for use with a timer (donor `clamp_timeout`).
 *
 * - `undefined`/`null` stay unbounded.
 * - Non-positive values become unbounded — the donor's "0 disables the bound"
 *   convention, kept so a user can turn a deadline off without a second flag.
 * - Values above {@link MAX_SAFE_TIMEOUT_MS} are capped, never wrapped.
 * - Non-numeric or NaN values are treated as unset rather than throwing: a
 *   malformed setting must not break the call path the deadline was protecting.
 */
export function clampTimeout(timeoutMs: unknown): number | undefined {
  if (timeoutMs === undefined || timeoutMs === null) return undefined;
  const value = typeof timeoutMs === 'number' ? timeoutMs : Number(timeoutMs);
  if (typeof timeoutMs === 'boolean' || !Number.isFinite(value)) return undefined;
  if (value <= 0) return undefined;
  return Math.min(Math.floor(value), MAX_SAFE_TIMEOUT_MS);
}

export interface ResolveTimeoutInput {
  /** The workspace/agent setting, when one is configured. Wins outright. */
  readonly configured?: unknown;
  /** A legacy source (an env string the host read). Back-compat bridge only. */
  readonly legacy?: unknown;
  /** The registered default for this call site. */
  readonly fallback?: unknown;
}

/**
 * Resolve one timeout in milliseconds, config first (donor `resolve_timeout`).
 *
 * Precedence is `configured` > `legacy` > `fallback`, and an INVALID value falls
 * THROUGH to the next source instead of resolving as unbounded. The donor marks
 * that as "do not simplify this away" (:222-228) and it is the whole point: a
 * typo'd setting must not silently disable a deadline. A value that is merely
 * non-positive is not invalid — it is the explicit "unbounded" request, and it
 * stops the search.
 */
export function resolveTimeout(input: ResolveTimeoutInput): number | undefined {
  for (const candidate of [input.configured, input.legacy, input.fallback]) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === 'boolean') continue;
    const value = typeof candidate === 'number' ? candidate : Number(candidate);
    if (!Number.isFinite(value)) continue;
    return clampTimeout(value);
  }
  return undefined;
}

/** A deadline enforced by THIS layer expired — never a provider or transport timeout. */
export class DeadlineExpiredError extends Error {
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`deadline expired after ${timeoutMs}ms: ${label}`);
    this.name = 'DeadlineExpiredError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export interface RunWithDeadlineOptions {
  /** Resolved+clamped bound; `undefined` runs the operation unbounded. */
  readonly timeoutMs: number | undefined;
  /** A fixed, app-authored label for the durable record. Never provider text. */
  readonly label: string;
  /** An outer signal (cancellation) the deadline composes with. */
  readonly signal?: AbortSignal;
}

/**
 * Run one bounded operation. The operation receives a signal that aborts when
 * the deadline expires or the outer signal fires, so a cooperative callee stops
 * doing work; an uncooperative one is ABANDONED — the deadline wins even if the
 * operation later settles, because a caller that has been told the bound expired
 * must never be handed a result afterwards. The abandoned promise's outcome is
 * observed so it can never surface as an unhandled rejection.
 *
 * Exceptions from the operation propagate unchanged — only the TIMEOUT outcome
 * is reified, because that is the outcome call sites keep getting wrong.
 */
export async function runWithDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: RunWithDeadlineOptions
): Promise<T> {
  const bound = clampTimeout(options.timeoutMs);
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const started = operation(controller.signal);
  if (bound === undefined) {
    try {
      return await started;
    } finally {
      options.signal?.removeEventListener('abort', onOuterAbort);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DeadlineExpiredError(options.label, bound));
    }, bound);
  });
  // Attached before the race so an abandoned operation that rejects later is
  // already observed; the race still reports the deadline, not this handler.
  started.catch(() => undefined);
  try {
    return await Promise.race([started, expiry]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
}
