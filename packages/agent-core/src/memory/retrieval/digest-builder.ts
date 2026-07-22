// Recall digest builder (W4 D7).
//
// The store returns RRF-fused candidate streams (durable items + evidence) with
// raw signals. This module applies the product policy — the post-fusion weight
// table, pin floor, diversity cap, and char budgets in `weight-and-budget.ts` —
// and maps the survivors into the runtime-neutral `MemoryRecallSnippet[]` the
// `MemoryReadPort.recallDigest` contract returns. Durable snippets keep their
// policy order (pin-first, then weighted rank, diversified, budget-capped);
// evidence follows, budgeted separately. The frozen-per-conversation snapshot
// (D6) is applied by the production read adapter (S3) around this pure builder.

import type {
  DurableMemorySnippet,
  EvidenceMemorySnippet,
  MemoryRecallSnippet,
  MemorySourceRef,
} from '../../turn-loop/types.js';
import {
  type EvidenceCandidate,
  type FusedCandidate,
  type RecallContext,
  selectEvidenceCandidates,
  selectWeightedCandidates,
} from './weight-and-budget.js';

export interface BuildRecallDigestInput {
  readonly items: readonly FusedCandidate[];
  readonly evidence?: readonly EvidenceCandidate[];
  readonly context?: RecallContext;
  readonly options?: {
    readonly durableMaxChars?: number;
    readonly evidenceMaxChars?: number;
    readonly maxPerSourceConversation?: number;
    readonly maxItems?: number;
  };
}

export interface RecallDigest {
  /** Durable + evidence snippets in policy order, ready for the prompt. */
  readonly snippets: readonly MemoryRecallSnippet[];
  /** Ids of the durable items that survived the budget (for a recall-touch write). */
  readonly surfacedMemoryIds: readonly string[];
}

function toSourceRefs(
  refs: EvidenceCandidate['sourceRefs']
): readonly MemorySourceRef[] | undefined {
  if (!refs || refs.length === 0) return undefined;
  return refs.map((ref) => ({
    kind: ref.kind as MemorySourceRef['kind'],
    id: ref.id,
    ...(ref.partId !== undefined ? { partId: ref.partId } : {}),
  }));
}

/**
 * Apply recall policy to fused candidate streams and produce the digest
 * snippets. Pure: no store, no clock beyond `context.now` (defaulted by the
 * weight table). Cold start (no candidates) returns empty snippets — never
 * throws, never NaN.
 */
export function buildRecallDigest(input: BuildRecallDigestInput): RecallDigest {
  const durableSelected = selectWeightedCandidates(input.items, input.context ?? {}, {
    ...(input.options?.durableMaxChars !== undefined
      ? { maxChars: input.options.durableMaxChars }
      : {}),
    ...(input.options?.maxPerSourceConversation !== undefined
      ? { maxPerSourceConversation: input.options.maxPerSourceConversation }
      : {}),
    ...(input.options?.maxItems !== undefined ? { maxItems: input.options.maxItems } : {}),
  });

  const evidenceSelected = selectEvidenceCandidates(input.evidence ?? [], {
    ...(input.options?.evidenceMaxChars !== undefined
      ? { maxChars: input.options.evidenceMaxChars }
      : {}),
  });

  const durable: DurableMemorySnippet[] = durableSelected.map((candidate) => ({
    kind: 'durable',
    text: candidate.content,
    score: candidate.weightedScore,
    ...(candidate.pinnedByUser ? { pinnedByUser: true } : {}),
  }));

  const evidence: EvidenceMemorySnippet[] = evidenceSelected.map((candidate) => {
    const sourceRefs = toSourceRefs(candidate.sourceRefs);
    return {
      kind: 'evidence',
      text: candidate.text,
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      ...(candidate.score !== undefined ? { score: candidate.score } : {}),
      ...(candidate.kind !== undefined ? { evidenceKind: candidate.kind } : {}),
      ...(candidate.paths !== undefined ? { paths: candidate.paths } : {}),
      ...(candidate.apps !== undefined ? { apps: candidate.apps } : {}),
      ...(candidate.externalIds !== undefined ? { externalIds: candidate.externalIds } : {}),
      ...(sourceRefs !== undefined ? { sourceRefs } : {}),
      ...(candidate.createdAt !== undefined ? { createdAt: candidate.createdAt } : {}),
      ...(candidate.conversationId !== undefined
        ? { conversationId: candidate.conversationId }
        : {}),
      ...(candidate.taskId !== undefined ? { taskId: candidate.taskId } : {}),
    };
  });

  return {
    snippets: Object.freeze([...durable, ...evidence]),
    surfacedMemoryIds: Object.freeze(durableSelected.map((candidate) => candidate.id)),
  };
}
