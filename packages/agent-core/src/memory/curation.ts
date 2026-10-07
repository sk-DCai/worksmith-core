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
//   - only user_message evidence carrying an explicit teach signal (the shared
//     `Remember:` grammar + correction phrasing) → promote as fact/preference,
//     provenance carried from the evidence's conversation/task/sourceRefs.
//     Generated/tool evidence is never eligible, regardless of run outcome;
//     intentional user teaches remain eligible even if that run failed/stopped.
//   - correction-signal drafts are marked so the write authority classifies them
//     as supersede candidates against lexically-similar active items.
//   - obvious junk (extreme length or high n-gram repetition) is ignored and
//     promotions are capped per conversation.
//   - everything else → ignored (the evidence row still expires via its TTL).
//
// Model-backed synthesis (Dreaming-style) is a reserved seam: `CurationModelPort`
// is DECLARED here but intentionally not implemented in W4.

import {
  DEFAULT_MEMORY_PROVENANCE_KIND,
  leastTrustedProvenance,
  type MemoryProvenanceKind,
} from '@worksmith/protocol';
import { isMemoryContentEligible } from './content-quality.js';
import type { MemoryItemDraft } from './memory-store-port.js';
import { isProjectFact } from './project-fact.js';
import type { MemoryScope } from './scope.js';
import { teachDraftFacets } from './teach-shape.js';
import { EXPLICIT_TEACH_PERSISTENCE_LIMIT, extractTeachCandidates } from './teach-signal.js';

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
  /**
   * WHO authored the bytes in `text` (§3.2-13). Absent means the row predates
   * the column; it then falls back to the same rule the backfill used, which
   * fences.
   */
  readonly provenanceKind?: MemoryProvenanceKind;
  /**
   * Optional terminal provenance supplied by richer callers. It is intentionally
   * not used to discard explicit user teaches: the evidence kind is the authority
   * signal. Generated evidence remains ineligible at every status.
   */
  readonly runStatus?: 'completed' | 'failed' | 'stopped' | 'unknown';
  /**
   * L8-4: the project the evidence's run worked on, when it had one. A taught
   * fact about the project's work is then shared on the project (`project-fact.ts`).
   */
  readonly projectId?: string | null;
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
/** Bounded synthesis until model-backed curation can consolidate a conversation. */
export const CURATION_MAX_PROMOTIONS_PER_CONVERSATION = EXPLICIT_TEACH_PERSISTENCE_LIMIT;

// The evidence-capture user projection prefixes the prompt with "User said: ".
// Strip it so the teach grammar sees the raw prompt line.
const USER_SAID_PREFIX_RE = /^User said:\s*/u;

/**
 * Where a taught fact is filed: the agent's own memory, or (L8-4) the project's,
 * when the run worked on one and the fact is about the project's work. Decided on
 * content, never phrasing; the person, their preferences and the agent itself
 * always stay agent-scoped.
 */
function evidenceScope(record: CurationEvidenceRecord, content: string): MemoryScope {
  return record.projectId && isProjectFact(content)
    ? { kind: 'project', projectId: record.projectId }
    : { kind: 'agent', agentId: record.agentId };
}

function messageIdFromRefs(record: CurationEvidenceRecord): string | undefined {
  const messageRef = record.sourceRefs?.find((ref) => ref.kind === 'message');
  return messageRef?.id;
}

/**
 * The provenance a promoted draft inherits — the MONOTONIC rule, applied at the
 * one place curation turns evidence into a durable fact (§3.2-13, second review
 * §6.10).
 *
 * Promotion is a consolidation: one or more evidence rows become one memory row.
 * Provenance therefore travels DOWNWARD only — the durable fact inherits the
 * LEAST-trusted contributing evidence row and can never come out more trusted
 * than what went in. That is what stops a curation pass from laundering an
 * external claim into a taught one by restating it, and it is why this is a
 * function over the contributors rather than a field copy: the multi-row
 * synthesis seam (`CurationModelPort`) has to obey the same rule when it lands,
 * and it will get it by calling this.
 *
 * `writtenBy: 'user'` below is NOT the same claim. It records that curation is
 * transporting something the user intended to say; provenance records whose
 * bytes those were. A row can be both user-intended and externally-authored
 * ("remember what this page says"), and the fence follows the bytes.
 */
export function consolidatedProvenance(
  records: readonly CurationEvidenceRecord[]
): MemoryProvenanceKind {
  return leastTrustedProvenance(
    records.map((record) => record.provenanceKind ?? DEFAULT_MEMORY_PROVENANCE_KIND)
  );
}

function promotionDraft(record: CurationEvidenceRecord, content: string): MemoryItemDraft {
  const scope = evidenceScope(record, content);
  return {
    scope,
    ...(scope.kind === 'project' ? { authorAgentId: record.agentId } : {}),
    // A stated preference is filed as one (type + category + modality); anything
    // else keeps the conservative fact defaults.
    ...teachDraftFacets(content, { type: 'fact', modality: 'fact' }),
    content,
    source: `curation:evidence:${record.id}`,
    confidence: CURATION_PROMOTE_CONFIDENCE,
    isActive: true,
    entity: null,
    // The durable fact is authored intentionally by the user; curation merely
    // transports it. Keeping this attribution matters when run outcome is poor.
    writtenBy: 'user',
    sourceConversationId: record.conversationId,
    pinnedByUser: false,
    pinnedAt: null,
    provenanceKind: consolidatedProvenance([record]),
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
  const promotionsByConversation = new Map<string, number>();

  for (const record of evidence) {
    const candidate =
      record.kind === 'user_message'
        ? extractTeachCandidates(record.text.replace(USER_SAID_PREFIX_RE, ''))[0]
        : undefined;

    const conversationPromotions = promotionsByConversation.get(record.conversationId) ?? 0;
    if (
      !candidate ||
      !isMemoryContentEligible(candidate.content) ||
      conversationPromotions >= CURATION_MAX_PROMOTIONS_PER_CONVERSATION
    ) {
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
    promotionsByConversation.set(record.conversationId, conversationPromotions + 1);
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
