import { isMainThread } from 'node:worker_threads';

/*
 * Cost guards for code that must stay linear: "the subject costs less than
 * `ratio` times the control". A quadratic regression is slow in every sample,
 * so the guard catches it; what it must not do is fail because the machine was
 * busy. Three things keep a busy gate out of the verdict:
 *
 * - CPU time, not wall time, whenever the test runs in its own process (vitest's
 *   forks pool): a process that is descheduled spends no CPU time, so a pause
 *   costs nothing. In a worker thread the process clock would count the other
 *   threads too, so there it falls back to wall time.
 * - Interleaved samples (control, subject, control, subject ...), so a stretch
 *   of load lands on both sides instead of one, and the minimum of each side.
 * - Up to three attempts; the guard fails only if every attempt breaks the ratio.
 *
 * TRAIN 64's gate failed at load 41 when the samples of each side were taken in
 * separate batches and a pause landed on the subject's batch alone.
 */

/** Milliseconds on the clock the guard trusts: process CPU time in a forked worker. */
export const costClockMs: () => number = isMainThread
  ? () => {
      const { user, system } = process.cpuUsage();
      return (user + system) / 1000;
    }
  : () => performance.now();

/** Cost of one call of `work`, on {@link costClockMs}. */
export const costOfMs = (work: () => void): number => {
  const started = costClockMs();
  work();
  return costClockMs() - started;
};

export interface CostComparison {
  readonly subjectMs: number;
  readonly controlMs: number;
  /** `ratio` times the control's cost, or times `floorMs` when the control is cheaper. */
  readonly limitMs: number;
  readonly attempts: number;
}

export interface CostRatioOptions {
  readonly ratio: number;
  /** The control's cost is never taken as less than this, so a near-zero control can't fail it. */
  readonly floorMs?: number;
  readonly samples?: number;
  readonly warmups?: number;
  readonly attempts?: number;
}

/**
 * Measures `subject` against `control` and returns the first attempt within the
 * ratio, or the closest of the attempts that all broke it. Assert with
 * `expect(cost.subjectMs).toBeLessThan(cost.limitMs)`.
 */
export const compareCost = (
  subject: () => void,
  control: () => void,
  { ratio, floorMs = 0.05, samples = 9, warmups = 3, attempts = 3 }: CostRatioOptions
): CostComparison => {
  let closest: CostComparison | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    for (let index = 0; index < warmups; index += 1) {
      control();
      subject();
    }
    let controlMs = Number.POSITIVE_INFINITY;
    let subjectMs = Number.POSITIVE_INFINITY;
    for (let index = 0; index < samples; index += 1) {
      controlMs = Math.min(controlMs, costOfMs(control));
      subjectMs = Math.min(subjectMs, costOfMs(subject));
    }
    const comparison = {
      subjectMs,
      controlMs,
      limitMs: Math.max(controlMs, floorMs) * ratio,
      attempts: attempt,
    };
    if (comparison.subjectMs < comparison.limitMs) return comparison;
    if (!closest || subjectMs / comparison.limitMs < closest.subjectMs / closest.limitMs)
      closest = comparison;
  }
  return closest ?? { subjectMs: Number.NaN, controlMs: Number.NaN, limitMs: 0, attempts };
};

/**
 * {@link compareCost} for async work (a tool's `execute` awaits its port): the
 * same clock, interleaved samples and attempts, each call awaited in turn.
 */
export const compareCostAsync = async (
  subject: () => Promise<unknown>,
  control: () => Promise<unknown>,
  { ratio, floorMs = 0.05, samples = 9, warmups = 3, attempts = 3 }: CostRatioOptions
): Promise<CostComparison> => {
  const costOf = async (work: () => Promise<unknown>): Promise<number> => {
    const started = costClockMs();
    await work();
    return costClockMs() - started;
  };
  let closest: CostComparison | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    for (let index = 0; index < warmups; index += 1) {
      await control();
      await subject();
    }
    let controlMs = Number.POSITIVE_INFINITY;
    let subjectMs = Number.POSITIVE_INFINITY;
    for (let index = 0; index < samples; index += 1) {
      controlMs = Math.min(controlMs, await costOf(control));
      subjectMs = Math.min(subjectMs, await costOf(subject));
    }
    const comparison = {
      subjectMs,
      controlMs,
      limitMs: Math.max(controlMs, floorMs) * ratio,
      attempts: attempt,
    };
    if (comparison.subjectMs < comparison.limitMs) return comparison;
    if (!closest || subjectMs / comparison.limitMs < closest.subjectMs / closest.limitMs)
      closest = comparison;
  }
  return closest ?? { subjectMs: Number.NaN, controlMs: Number.NaN, limitMs: 0, attempts };
};
