import { z } from 'zod';
import { createSignalDrivenPromotionPolicy, promotionSignalQualifies } from './signal-driven.js';
import {
  type PromotionReason,
  type PromotionSignal,
  promotionSignalSchema,
  type TaskPromotionPolicy,
} from './task-promotion-policy.js';

export const startPromotionCandidateSchema = z
  .object({
    candidateId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
  })
  .strict();

export type PromotionCandidateState = 'open' | 'promoted' | 'closed' | 'discarded';
export interface PromotionCandidate {
  readonly candidateId: string;
  readonly taskId: string;
  readonly title: string;
  readonly state: PromotionCandidateState;
  readonly reasons: readonly PromotionReason[];
  readonly startedAt: number;
  readonly promotedAt: number | null;
  readonly endedAt: number | null;
}

export type ObservePromotionOutcome = {
  readonly kind: 'promoted' | 'reason_appended' | 'ignored';
  readonly candidate: PromotionCandidate;
};
export type ClosePromotionOutcome = {
  readonly kind: 'task_ended' | 'discarded';
  readonly candidate: PromotionCandidate;
};

export interface CandidateLifecycleOptions {
  readonly policy?: TaskPromotionPolicy;
  readonly now?: () => number;
  readonly onPromote?: (candidate: PromotionCandidate) => void;
  readonly onTaskEnd?: (candidate: PromotionCandidate) => void;
  readonly onDiscard?: (candidate: PromotionCandidate) => void;
}

export class CandidateLifecycle {
  readonly #policy: TaskPromotionPolicy;
  readonly #now: () => number;
  #candidate: PromotionCandidate | null = null;

  public constructor(private readonly options: CandidateLifecycleOptions = {}) {
    this.#policy = options.policy ?? createSignalDrivenPromotionPolicy();
    this.#now = options.now ?? Date.now;
  }

  public current(): PromotionCandidate | null {
    return this.#candidate;
  }

  public start(input: z.input<typeof startPromotionCandidateSchema>): PromotionCandidate {
    this.close();
    const parsed = startPromotionCandidateSchema.parse(input);
    this.#candidate = Object.freeze({
      ...parsed,
      state: 'open',
      reasons: Object.freeze([]),
      startedAt: this.#now(),
      promotedAt: null,
      endedAt: null,
    });
    return this.#candidate;
  }

  public observe(input: PromotionSignal): ObservePromotionOutcome {
    const signal = promotionSignalSchema.parse(input);
    const candidate = this.#candidate;
    if (candidate === null || !['open', 'promoted'].includes(candidate.state)) {
      throw new Error('No open promotion candidate');
    }
    if (!promotionSignalQualifies(signal)) return { kind: 'ignored', candidate };
    if (candidate.state === 'promoted') return this.#appendReason(candidate, signal.reason);
    if (this.#policy.evaluate(signal).kind !== 'promote') return { kind: 'ignored', candidate };
    const promoted = Object.freeze({
      ...candidate,
      state: 'promoted' as const,
      reasons: Object.freeze([signal.reason]),
      promotedAt: this.#now(),
    });
    this.#candidate = promoted;
    this.options.onPromote?.(promoted);
    return { kind: 'promoted', candidate: promoted };
  }

  public close(): ClosePromotionOutcome | null {
    const candidate = this.#candidate;
    if (candidate === null) return null;
    const promoted = candidate.state === 'promoted';
    const closed = Object.freeze({
      ...candidate,
      state: promoted ? ('closed' as const) : ('discarded' as const),
      endedAt: this.#now(),
    });
    this.#candidate = null;
    if (promoted) this.options.onTaskEnd?.(closed);
    else this.options.onDiscard?.(closed);
    return { kind: promoted ? 'task_ended' : 'discarded', candidate: closed };
  }

  #appendReason(candidate: PromotionCandidate, reason: PromotionReason): ObservePromotionOutcome {
    const reasons = candidate.reasons.includes(reason)
      ? candidate.reasons
      : [...candidate.reasons, reason];
    const updated = Object.freeze({ ...candidate, reasons: Object.freeze(reasons) });
    this.#candidate = updated;
    return { kind: 'reason_appended', candidate: updated };
  }
}
