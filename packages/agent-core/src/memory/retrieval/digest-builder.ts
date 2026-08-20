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

import { DEFAULT_MEMORY_PROVENANCE_KIND, type MemoryProvenanceKind } from '@worksmith/protocol';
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

/**
 * The taint discriminator rides ALONGSIDE the scoring types, not inside them.
 *
 * `weight-and-budget.ts` is LOCKED (W4 §D7): it owns the post-fusion weight
 * table and nothing else, and provenance must never become an input to ranking —
 * an external memory that survives the budget is fenced, not down-weighted, and
 * a fact the user taught does not outrank a fetched one for being trusted.
 * Extending the candidate types here keeps the two concerns in the two files
 * that own them, and the selection functions pass the extra field through
 * structurally.
 */
export interface ProvenancedFusedCandidate extends FusedCandidate {
  readonly provenanceKind?: MemoryProvenanceKind;
}

export interface ProvenancedEvidenceCandidate extends EvidenceCandidate {
  readonly provenanceKind?: MemoryProvenanceKind;
}

export interface BuildRecallDigestInput {
  readonly items: readonly ProvenancedFusedCandidate[];
  readonly evidence?: readonly ProvenancedEvidenceCandidate[];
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
 * Rebuild the id → provenance map from the INPUT candidates.
 *
 * The selection functions are typed on the locked candidate shapes, so the extra
 * field survives at runtime but not in the type. Reading it back off the input
 * by id is the honest way to recover it without widening a locked signature, and
 * it costs one map over a list that is already bounded by the recall limits.
 *
 * A candidate with no stamped provenance resolves to the fail-CLOSED default
 * (`derived`, which fences). An unlabelled row is one we cannot prove the user
 * authored, and the cost of fencing a fact they did type is a delimiter; the
 * cost of not fencing one an injection wrote is the whole boundary.
 */
function provenanceById(
  candidates: readonly { readonly id: string; readonly provenanceKind?: MemoryProvenanceKind }[]
): ReadonlyMap<string, MemoryProvenanceKind> {
  const byId = new Map<string, MemoryProvenanceKind>();
  for (const candidate of candidates) {
    byId.set(candidate.id, candidate.provenanceKind ?? DEFAULT_MEMORY_PROVENANCE_KIND);
  }
  return byId;
}

/**
 * Apply recall policy to fused candidate streams and produce the digest
 * snippets. Pure: no store, no clock beyond `context.now` (defaulted by the
 * weight table). Cold start (no candidates) returns empty snippets — never
 * throws, never NaN.
 *
 * Every snippet leaves here carrying a resolved `provenanceKind`, because this
 * is the freeze point: the snapshot the digest becomes is what every later turn
 * of the conversation renders, so a snippet that left without its origin could
 * never get one back.
 */
export function buildRecallDigest(input: BuildRecallDigestInput): RecallDigest {
  const durableProvenance = provenanceById(input.items);
  const evidenceProvenance = provenanceById(input.evidence ?? []);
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
    provenanceKind: durableProvenance.get(candidate.id) ?? DEFAULT_MEMORY_PROVENANCE_KIND,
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
      provenanceKind: evidenceProvenance.get(candidate.id) ?? DEFAULT_MEMORY_PROVENANCE_KIND,
    };
  });

  return {
    snippets: Object.freeze([...durable, ...evidence]),
    surfacedMemoryIds: Object.freeze(durableSelected.map((candidate) => candidate.id)),
  };
}
