// Deterministic curation v1 (W4 D5).
//
// No model call: the gate must run hermetically and no background model infra
// exists. `curateEvidence` consumes uncurated evidence for ONE agent and emits
// promote/ignore decisions. Promotions carry a `MemoryItemDraft` that the caller
// routes through the write authority (`applyMemoryWrite`) — curation never
// writes to the store directly, so create/reinforce/supersede classification
// still happens in exactly one place.
//
// v1 rules (conservative, tested):
//   - user_message evidence carrying an explicit teach signal (the shared
//     `Remember:` grammar + correction phrasing) → promote as fact/preference,
//     provenance carried from the evidence's conversation/task/sourceRefs.
//   - correction-signal drafts are marked so the write authority classifies them
//     as supersede candidates against lexically-similar active items.
//   - everything else → ignored (the evidence row still expires via its TTL).
//
// Model-backed synthesis (Dreaming-style) is a reserved seam: `CurationModelPort`
// is DECLARED here but intentionally not implemented in W4.

import type { MemoryItemDraft } from './memory-store-port.js';
import type { MemoryScope } from './scope.js';
import { extractTeachCandidates } from './teach-signal.js';

/** Curation status an evidence row can hold (mirrors the store's enum). */
export type EvidenceCurationStatus = 'uncurated' | 'promoted' | 'ignored';

/** Kinds of evidence the deterministic pass distinguishes. */
export type CurationEvidenceKind = 'user_message' | 'tool_finish';

/**
 * A decoded evidence row as curation reads it. Structurally a subset of the
 * store's evidence surface (D4) so curation stays decoupled from packages/db.
 */
export interface CurationEvidenceRecord {
  readonly id: string;
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string | null;
  readonly kind: CurationEvidenceKind;
  readonly title: string;
  readonly text: string;
  readonly sourceRefs?: readonly {
    readonly kind: string;
    readonly id: string;
    readonly partId?: string | null;
  }[];
  readonly createdAt: number;
}

/** Provenance carried onto a promoted draft (D10 part-level shape). */
export interface CurationProvenance {
  readonly conversationId: string;
  readonly messageId?: string;
  readonly partId?: string;
  readonly agentRunId?: string;
  readonly seq?: number;
}

export interface CurationPromotion {
  readonly kind: 'promote';
  readonly evidenceId: string;
  readonly draft: MemoryItemDraft;
  /** Correction signal ⇒ the write authority should treat this as a supersede candidate. */
  readonly correction: boolean;
  readonly provenance: CurationProvenance;
}

export interface CurationIgnore {
  readonly kind: 'ignore';
  readonly evidenceId: string;
}

export type CurationDecision = CurationPromotion | CurationIgnore;

export interface CurationResult {
  readonly decisions: readonly CurationDecision[];
  /** Evidence ids to stamp `promoted`. */
  readonly promotedEvidenceIds: readonly string[];
  /** Evidence ids to stamp `ignored`. */
  readonly ignoredEvidenceIds: readonly string[];
}

// Default confidence for a deterministically promoted teach fact. Conservative:
// below a user page-create (implicitly 1.0) but above ambient chatter.
export const CURATION_PROMOTE_CONFIDENCE = 0.7;

// The evidence-capture user projection prefixes the prompt with "User said: ".
// Strip it so the teach grammar sees the raw prompt line.
const USER_SAID_PREFIX_RE = /^User said:\s*/u;

function evidenceScope(agentId: string): MemoryScope {
  return { kind: 'agent', agentId };
}

function messageIdFromRefs(record: CurationEvidenceRecord): string | undefined {
  const messageRef = record.sourceRefs?.find((ref) => ref.kind === 'message');
  return messageRef?.id;
}

function promotionDraft(record: CurationEvidenceRecord, content: string): MemoryItemDraft {
  return {
    scope: evidenceScope(record.agentId),
    type: 'fact',
    category: null,
    content,
    source: `curation:evidence:${record.id}`,
    confidence: CURATION_PROMOTE_CONFIDENCE,
    isActive: true,
    entity: null,
    modality: 'fact',
    writtenBy: 'agent',
    sourceConversationId: record.conversationId,
    pinnedByUser: false,
    pinnedAt: null,
  };
}

/**
 * Deterministic curation of one agent's uncurated evidence. Pure: no store, no
 * clock. Only `user_message` evidence with an explicit teach signal is promoted;
 * tool-finish and signal-free messages are ignored. A single evidence row can
 * yield at most one promotion (the first teach candidate) — the conservative v1
 * choice, matching the inline extractor's per-message discipline while leaving
 * multi-fact synthesis to the model-curation seam.
 */
export function curateEvidence(evidence: readonly CurationEvidenceRecord[]): CurationResult {
  const decisions: CurationDecision[] = [];
  const promotedEvidenceIds: string[] = [];
  const ignoredEvidenceIds: string[] = [];

  for (const record of evidence) {
    const candidate =
      record.kind === 'user_message'
        ? extractTeachCandidates(record.text.replace(USER_SAID_PREFIX_RE, ''))[0]
        : undefined;

    if (!candidate) {
      decisions.push({ kind: 'ignore', evidenceId: record.id });
      ignoredEvidenceIds.push(record.id);
      continue;
    }

    const messageId = messageIdFromRefs(record);
    const provenance: CurationProvenance = {
      conversationId: record.conversationId,
      ...(messageId ? { messageId } : {}),
    };
    decisions.push({
      kind: 'promote',
      evidenceId: record.id,
      draft: promotionDraft(record, candidate.content),
      correction: candidate.correction,
      provenance,
    });
    promotedEvidenceIds.push(record.id);
  }

  return {
    decisions: Object.freeze(decisions),
    promotedEvidenceIds: Object.freeze(promotedEvidenceIds),
    ignoredEvidenceIds: Object.freeze(ignoredEvidenceIds),
  };
}

/**
 * Reserved seam for model-backed synthesis (Dreaming-style). W4 declares the
 * shape so the utility scheduler can grow a synthesis pass later without a
 * contract change; it is intentionally NOT implemented in W4 (D5).
 */
export interface CurationModelPort {
  /**
   * Synthesize durable memory drafts from a batch of evidence. A future
   * implementation revises and consolidates facts over time; W4 ships no
   * implementation and the deterministic path never calls this.
   */
  synthesize(input: {
    readonly agentId: string;
    readonly evidence: readonly CurationEvidenceRecord[];
  }): Promise<readonly MemoryItemDraft[]>;
}
