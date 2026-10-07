// Post-fusion weighting + budget — the product-policy half of recall (W4 D7).
//
// Data-plane vs policy split (LOCKED): the store does retrieval + RRF fusion of
// its streams (lexical items + lexical evidence; a vector stream folds in later,
// additive-never-gating). THIS module owns the product policy applied OUTSIDE
// storage: the post-fusion weight table, the pin floor (guaranteed inclusion),
// the per-source-conversation diversity cap, and the char budgets — so tuning a
// weight never requires a schema/store change.
//
// Weight table (donor semantics, adapted to the Worksmith memory model — no
// workspace/channel/app facets in v1):
//   - pin floor: guaranteed inclusion, top of the result set
//   - × MEMORY_TYPE_WEIGHT[type]   (rule/fact = 3, preference/context = 2, procedure = 1)
//   - supersession-terminal × 1.5  (memory not superseded)
//   - last-confirmed boost  × 1.2  (lastConfirmedAt within 30 days)
//   - recency-of-access boost × 1.1 (lastAccessedAt within 7 days; no-ops when absent)

import { isMemoryContentEligible } from '../content-quality.js';
import type { MemoryType } from '../memory-store-port.js';

/** Higher = more important. Public so tests can pin the values. */
export const MEMORY_TYPE_WEIGHT: Readonly<Record<MemoryType, number>> = {
  fact: 3,
  rule: 3,
  preference: 2,
  context: 2,
  procedure: 1,
};

export const SUPERSESSION_TERMINAL_WEIGHT = 1.5;
export const LAST_CONFIRMED_WEIGHT = 1.2;
export const RECENCY_ACCESS_WEIGHT = 1.1;

const MS_PER_DAY = 1000 * 60 * 60 * 24;
export const LAST_CONFIRMED_WINDOW_DAYS = 30;
export const RECENCY_ACCESS_WINDOW_DAYS = 7;

// Diversity + budget caps (hermes/donor numbers, LOCKED by D7).
export const MAX_PER_SOURCE_CONVERSATION = 3;
export const DURABLE_BUDGET_CHARS = 2200;
export const EVIDENCE_BUDGET_CHARS = 1375;

/**
 * A fused durable candidate as the store's recall data plane returns it: the RRF
 * score plus the raw signals the weight table needs. `lastAccessedAt` is a
 * forward-compat hook — it no-ops when absent.
 */
export interface FusedCandidate {
  readonly id: string;
  readonly content: string;
  readonly type: MemoryType;
  readonly pinnedByUser: boolean;
  readonly rrfScore: number;
  readonly sourceConversationId?: string | null;
  readonly supersededAt?: number | null;
  readonly lastConfirmedAt?: number | null;
  readonly lastAccessedAt?: number | null;
}

/** Query-time context the boosts compare against. */
export interface RecallContext {
  /** Injected for testability; defaults to `Date.now()`. */
  readonly now?: number;
}

export interface WeightedCandidate extends FusedCandidate {
  /** Post-fusion product-policy score (rrfScore × weight stack). */
  readonly weightedScore: number;
}

/**
 * Apply the locked post-fusion weight table to one candidate. Pure; returns the
 * multiplied score. Pinned rows still get a weighted score computed so ordering
 * among pinned rows is stable (the pin floor is applied at selection time).
 */
export function weightCandidate(candidate: FusedCandidate, context: RecallContext = {}): number {
  const now = context.now ?? Date.now();
  let score = candidate.rrfScore;

  score *= MEMORY_TYPE_WEIGHT[candidate.type] ?? 1;

  if (candidate.supersededAt == null) {
    score *= SUPERSESSION_TERMINAL_WEIGHT;
  }

  if (candidate.lastConfirmedAt != null) {
    const ageDays = (now - candidate.lastConfirmedAt) / MS_PER_DAY;
    if (ageDays >= 0 && ageDays <= LAST_CONFIRMED_WINDOW_DAYS) {
      score *= LAST_CONFIRMED_WEIGHT;
    }
  }

  if (candidate.lastAccessedAt != null) {
    const ageDays = (now - candidate.lastAccessedAt) / MS_PER_DAY;
    if (ageDays >= 0 && ageDays <= RECENCY_ACCESS_WINDOW_DAYS) {
      score *= RECENCY_ACCESS_WEIGHT;
    }
  }

  return score;
}

export interface SelectOptions {
  readonly maxChars?: number;
  readonly maxPerSourceConversation?: number;
  readonly maxItems?: number;
}

/**
 * Full post-fusion selection over durable candidates:
 *   1. weight every candidate via the locked table,
 *   2. pin floor — pinned rows are guaranteed inclusion, placed FIRST,
 *   3. diversify — at most `maxPerSourceConversation` per source conversation
 *      (pinned rows bypass the cap; a user pin is an explicit signal),
 *   4. budget — cap total characters (`DURABLE_BUDGET_CHARS`); at least one item
 *      is always admitted even if it alone exceeds the char budget, so a single
 *      long pinned memory is never silently dropped.
 * Input is not mutated.
 */
export function selectWeightedCandidates(
  candidates: readonly FusedCandidate[],
  context: RecallContext = {},
  options: SelectOptions = {}
): readonly WeightedCandidate[] {
  const maxChars = options.maxChars ?? DURABLE_BUDGET_CHARS;
  const maxPerConv = options.maxPerSourceConversation ?? MAX_PER_SOURCE_CONVERSATION;
  const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY;

  const weighted: WeightedCandidate[] = candidates
    // An explicit user pin is authoritative and preserves the existing pin-floor
    // contract. The heuristic only suppresses unpinned automatic/legacy rows.
    .filter((candidate) => candidate.pinnedByUser || isMemoryContentEligible(candidate.content))
    .map((candidate) => ({
      ...candidate,
      weightedScore: weightCandidate(candidate, context),
    }));

  const pinned = weighted
    .filter((candidate) => candidate.pinnedByUser)
    .sort((a, b) => b.weightedScore - a.weightedScore);
  const rest = weighted
    .filter((candidate) => !candidate.pinnedByUser)
    .sort((a, b) => b.weightedScore - a.weightedScore);

  const out: WeightedCandidate[] = [];
  const perConv = new Map<string, number>();
  let charsUsed = 0;

  const tryPush = (candidate: WeightedCandidate, enforceDiversify: boolean): void => {
    if (out.length >= maxItems) return;
    if (enforceDiversify && candidate.sourceConversationId) {
      const used = perConv.get(candidate.sourceConversationId) ?? 0;
      if (used >= maxPerConv) return;
    }
    const nextChars = charsUsed + candidate.content.length;
    if (out.length > 0 && nextChars > maxChars) return;
    out.push(candidate);
    charsUsed = nextChars;
    if (candidate.sourceConversationId) {
      perConv.set(
        candidate.sourceConversationId,
        (perConv.get(candidate.sourceConversationId) ?? 0) + 1
      );
    }
  };

  for (const candidate of pinned) tryPush(candidate, false);
  for (const candidate of rest) tryPush(candidate, true);

  return Object.freeze(out);
}

/** An evidence candidate as the store's recall data plane returns it. */
export interface EvidenceCandidate {
  readonly id: string;
  readonly text: string;
  readonly title?: string;
  readonly score?: number;
  readonly kind?:
    | 'message'
    | 'tool_trace'
    | 'file_event'
    | 'artifact'
    | 'command_run'
    | 'saas_object';
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly externalIds?: readonly string[];
  readonly sourceRefs?: readonly {
    readonly kind: string;
    readonly id: string;
    readonly partId?: string | null;
  }[];
  readonly createdAt?: number;
  readonly conversationId?: string;
  readonly taskId?: string | null;
}

/**
 * Budget the evidence stream by char count (score-desc, then created-desc). No
 * pinning or diversity — evidence is transient recent work. Input not mutated.
 */
export function selectEvidenceCandidates(
  candidates: readonly EvidenceCandidate[],
  options: { readonly maxChars?: number } = {}
): readonly EvidenceCandidate[] {
  const maxChars = options.maxChars ?? EVIDENCE_BUDGET_CHARS;
  const sorted = candidates
    .filter((candidate) => isMemoryContentEligible(candidate.text))
    .sort((a, b) => {
      const byScore = (b.score ?? 0) - (a.score ?? 0);
      if (byScore !== 0) return byScore;
      return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    });

  const out: EvidenceCandidate[] = [];
  let charsUsed = 0;
  for (const candidate of sorted) {
    const nextChars = charsUsed + candidate.text.length;
    if (out.length > 0 && nextChars > maxChars) continue;
    out.push(candidate);
    charsUsed = nextChars;
  }
  return Object.freeze(out);
}
