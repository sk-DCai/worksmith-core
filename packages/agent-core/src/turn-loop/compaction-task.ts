// COMPACTION AS A BACKGROUND TASK (L5b/L5d; pattern: codex-rs
// `core/src/tasks/compact.rs` — compaction is a `SessionTask` with the same
// lifecycle, cancellation token and abort-on-drop as any other task, not a
// special case bolted into the turn).
//
// WHAT WAS WRONG WITH DOING IT INLINE. `summarizeHistory` is awaited inside
// `assembleStepContext`, which is awaited inside `buildCheckpoint`, which is on
// the path of the user's next answer. So the first turn past the threshold pays
// for a whole extra provider round trip before it may start generating — on a
// long conversation, the summarization region is precisely the largest prompt
// the run has ever sent. The user experiences the moment their thread got
// interesting as the moment the agent got slow.
//
// THE SPLIT. Reading a summary is cheap and stays inline; WRITING one is a
// dispatch and moves here. A turn past the threshold therefore:
//
//   1. serves the cached summary if one covers the surface (no task, no wait);
//   2. otherwise requests a background compaction and proceeds THIS turn on the
//      model-free prune, which has already landed and is already durable.
//
// The one case that still blocks is the provider-confirmed overflow: the request
// has been refused, there is no "proceed on the prune" left to do, and a
// background task the turn does not wait for would just fail the turn while the
// summary it needed arrived a second later. `awaitSettled` is that path.
//
// SINGLE-FLIGHT PER THREAD, and that is the whole reason this is a scheduler
// rather than a floating promise. Every step of an agentic turn re-assembles the
// context; without a key, one long turn would fire a summarization dispatch per
// step, each billed, each racing the others to overwrite the same C-37 row.

export type CompactionTaskState =
  | 'running'
  /** A summary was produced and durably written. */
  | 'succeeded'
  /** The work ran and produced nothing to write (no cut, no summarizer, guard refused). */
  | 'skipped'
  /** The work threw. Never fails a turn — the prune already landed. */
  | 'failed'
  | 'cancelled';

export interface CompactionTaskRecord {
  readonly key: string;
  readonly state: CompactionTaskState;
  readonly startedAtMs: number;
  readonly settledAtMs?: number;
}

/**
 * The work one task performs. Resolves `true` when a summary was durably
 * written, `false` when there was nothing to write. Throwing is legal and lands
 * the task in `failed`.
 */
export type CompactionWork = (signal: AbortSignal) => Promise<boolean>;

export interface CompactionTaskHandle {
  readonly key: string;
  /** True when this call started work; false when it joined or shutdown refused admission. */
  readonly started: boolean;
  settled(): Promise<CompactionTaskRecord>;
}

/**
 * The identity a compaction is single-flighted under: one persistent thread, as
 * answered by one `(source, model)` pair.
 *
 * The pair is part of the key for the same reason C-37 keys the table by it — a
 * fallback model's summary must never be written over the summary the model that
 * normally answers would have produced.
 */
export function compactionTaskKey(input: {
  readonly agentId: string;
  readonly taskId?: string;
  readonly source: string;
  readonly model: string;
}): string {
  // JSON rather than a joined string: a model id carries `/` and `.` and a
  // source id is workspace-supplied, so no printable separator is provably
  // absent from all four parts, and a key that can collide is a key that can
  // single-flight two different threads into one summary.
  return JSON.stringify([input.agentId, input.taskId ?? null, input.source, input.model]);
}

/**
 * Typed compaction tasks with lifecycle, cancellation and abort-on-drop.
 *
 * Deliberately NOT a queue with a worker: a compaction has no ordering
 * relationship to any other compaction, and the only concurrency question that
 * matters — "is this thread already being compacted" — is answered by the key.
 */
/**
 * How long a key that skipped or failed waits before another dispatch may be
 * bought for it. Long enough that a persistently unstorable summary costs a
 * few dispatches a day, short enough that a transient store hiccup heals.
 */
const COMPACTION_RETRY_BACKOFF_MS = 5 * 60 * 1_000;

export class CompactionDrainTimeoutError extends Error {
  public constructor(
    public readonly timeoutMs: number,
    public readonly unsettledTaskCount: number
  ) {
    super(
      `Compaction shutdown exceeded ${String(timeoutMs)}ms with ${String(unsettledTaskCount)} task(s) unsettled`
    );
    this.name = 'CompactionDrainTimeoutError';
  }
}

export class CompactionTaskScheduler {
  readonly #inFlight = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly settled: Promise<CompactionTaskRecord>;
    }
  >();
  #last = new Map<string, CompactionTaskRecord>();
  #acceptingRequests = true;
  #drainPending = false;

  public constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * Start a compaction for `key`, or join the one already running. Once drain
   * begins, later requests return an immediately cancelled handle and never
   * invoke their work.
   *
   * Returns immediately in both cases. The returned promise is always resolved,
   * never rejected: a background task that rejected into nobody's `await` would
   * be an unhandled rejection that takes the utility process down, and a failed
   * compaction is a degraded turn rather than a broken one.
   */
  public request(input: {
    readonly key: string;
    readonly work: CompactionWork;
    /** The run's cancellation. When it aborts, so does this task (abort-on-drop). */
    readonly parentSignal?: AbortSignal;
  }): CompactionTaskHandle {
    if (!this.#acceptingRequests) {
      const settledAtMs = this.now();
      const cancelled: CompactionTaskRecord = {
        key: input.key,
        state: 'cancelled',
        startedAtMs: settledAtMs,
        settledAtMs,
      };
      this.#last.set(input.key, cancelled);
      return { key: input.key, started: false, settled: () => Promise.resolve(cancelled) };
    }
    const existing = this.#inFlight.get(input.key);
    if (existing !== undefined) {
      return { key: input.key, started: false, settled: () => existing.settled };
    }
    // A key whose last task produced nothing durable (skipped) or failed gets a
    // cooldown, not an immediate retry: without it, a summary the store refuses
    // to persist is redispatched — and billed — on every turn past the trigger.
    const last = this.#last.get(input.key);
    if (
      last !== undefined &&
      (last.state === 'skipped' || last.state === 'failed') &&
      last.settledAtMs !== undefined &&
      this.now() - last.settledAtMs < COMPACTION_RETRY_BACKOFF_MS
    ) {
      return { key: input.key, started: false, settled: () => Promise.resolve(last) };
    }
    const controller = new AbortController();
    const startedAtMs = this.now();
    const parent = input.parentSignal;
    const onParentAbort = (): void => controller.abort();
    if (parent !== undefined) {
      if (parent.aborted) controller.abort();
      else parent.addEventListener('abort', onParentAbort, { once: true });
    }
    const settled = this.#execute(input.key, input.work, controller, startedAtMs).finally(() => {
      parent?.removeEventListener('abort', onParentAbort);
      this.#inFlight.delete(input.key);
    });
    this.#inFlight.set(input.key, { controller, settled });
    return { key: input.key, started: true, settled: () => settled };
  }

  async #execute(
    key: string,
    work: CompactionWork,
    controller: AbortController,
    startedAtMs: number
  ): Promise<CompactionTaskRecord> {
    let state: CompactionTaskState;
    try {
      const wrote = await work(controller.signal);
      state = controller.signal.aborted ? 'cancelled' : wrote ? 'succeeded' : 'skipped';
    } catch {
      state = controller.signal.aborted ? 'cancelled' : 'failed';
    }
    const record: CompactionTaskRecord = {
      key,
      state,
      startedAtMs,
      settledAtMs: this.now(),
    };
    this.#last.set(key, record);
    return record;
  }

  /** The state of the task for `key`: in flight, or the last one that settled. */
  public stateOf(key: string): CompactionTaskState | undefined {
    if (this.#inFlight.has(key)) return 'running';
    return this.#last.get(key)?.state;
  }

  /** Wait for `key`'s task, or `undefined` when nothing has ever run for it. */
  public async awaitSettled(key: string): Promise<CompactionTaskRecord | undefined> {
    const existing = this.#inFlight.get(key);
    if (existing !== undefined) return existing.settled;
    return this.#last.get(key);
  }

  public cancel(key: string): void {
    this.#inFlight.get(key)?.controller.abort();
  }

  /** Abort-on-drop for the whole process: every task, at shutdown. */
  public cancelAll(): void {
    for (const task of this.#inFlight.values()) task.controller.abort();
  }

  /**
   * Shutdown path: abort everything and wait up to the caller-owned deadline.
   * A cooperative task settles its spend reservation before this resolves. A
   * timeout rejects explicitly: the utility owner must treat shutdown as
   * unclean, close its stores, and let a later post-expiry session's repair
   * conservatively classify any orphaned dispatch as `unknown`.
   */
  public async drain(options: { readonly timeoutMs: number }): Promise<void> {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new RangeError('Compaction drain timeout must be a positive safe integer');
    }
    if (this.#drainPending) throw new Error('Compaction scheduler drain is already pending');
    // Close admission before aborting or snapshotting. Aborting active runtime
    // runs can synchronously reach another context assembly; without this gate,
    // that path could start work after the snapshot and escape clean shutdown.
    this.#drainPending = true;
    this.#acceptingRequests = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      this.cancelAll();
      const tasks = [...this.#inFlight.values()];
      const unsettled = new Set(tasks);
      const settlement = Promise.all(
        tasks.map((task) =>
          task.settled.finally(() => {
            unsettled.delete(task);
          })
        )
      );
      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          reject(new CompactionDrainTimeoutError(options.timeoutMs, unsettled.size));
        }, options.timeoutMs);
      });
      await Promise.race([settlement, timeout]);
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      this.#drainPending = false;
    }
  }

  /** Test seam: forget settled records and reopen admission between isolated cases. */
  public reset(): void {
    if (this.#drainPending || this.#inFlight.size > 0) {
      throw new Error('Compaction scheduler cannot reset while work or drain is pending');
    }
    this.#last = new Map();
    this.#acceptingRequests = true;
  }
}

/**
 * The process-wide scheduler.
 *
 * Module-scoped for the reason `capabilityEpochTracker` is: the state it holds
 * is about a THREAD across turns, and a per-turn instance could not
 * single-flight anything — every step would look like the first.
 */
export const compactionTasks = new CompactionTaskScheduler();
