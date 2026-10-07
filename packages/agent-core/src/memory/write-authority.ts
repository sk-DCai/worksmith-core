// The single memory write authority (W4 D2).
//
// EVERY memory-item write — conservative inline capture, curation promotion,
// page create — flows through `applyMemoryWrite`. It classifies an incoming
// draft against the ACTIVE items already in the same namespace and applies one
// of four outcomes:
//
//   create    — nothing similar exists; write a fresh row.
//   reinforce — a near-identical active item exists and the draft is NOT a
//               correction; bump the existing row's lastConfirmedAt/confidence,
//               no new row.
//   supersede — the draft corrects a lexically-similar active item; the old row
//               is stamped supersededAt/supersededBy and a new active row is
//               written (corrections REPLACE, never edit).
//   coexist   — the draft is related but distinct from every active item; write
//               a fresh row alongside them.
//
// The classifier NEVER dedup-defaults to `create` on ambiguity: high overlap
// without a correction signal reinforces, a correction signal supersedes, and
// only genuinely novel content creates. Similarity is normalized-token overlap
// (a symmetric Jaccard over content tokens); correction intent is detected from
// explicit phrasing in the draft content.
//
// Being the one seam every conversational item write crosses, this is also where
// §D11 redaction applies to the DURABLE ITEM (the evidence path scrubs its own
// rows on capture). Masking happens BEFORE classification so a masked draft is
// compared against the masked content already stored — otherwise re-teaching the
// same credential would read as novel and mint a second row.

import { err, ok, type Result } from '../shared/result.js';
import type { MemoryItem, MemoryItemDraft, MemoryStorePort } from './memory-store-port.js';
import { redactSensitiveDetailed } from './redact-sensitive.js';
import { memoryNamespace } from './scope.js';

// Overlap at/above this threshold with no correction signal ⇒ reinforce.
export const REINFORCE_SIMILARITY_THRESHOLD = 0.6;
// A correction-signal draft supersedes the most similar active item at/above
// this (looser) threshold. Below it, a correction with no clear target creates.
export const CORRECTION_SIMILARITY_THRESHOLD = 0.3;
// Below this, unrelated content ⇒ create. Between it and the reinforce
// threshold (no correction) ⇒ coexist.
export const COEXIST_SIMILARITY_THRESHOLD = 0.3;

// Explicit correction phrasings the extractor and classifier both recognize.
// Anchored to intent words, not incidental substrings.
const CORRECTION_PATTERNS: readonly RegExp[] = [
  /\bactually\b/iu,
  /\bcorrection\b/iu,
  /\bno longer\b/iu,
  /\binstead\b/iu,
  /\bnot\s+.+?,?\s+(?:it'?s|it is|but)\b/iu,
  /\bscratch that\b/iu,
  /\bupdate:\s/iu,
  /\bchanged?\s+(?:to|from)\b/iu,
];

// Minimal English stopword set for token normalization — pruning these keeps
// overlap focused on content words so "Alice runs sales" vs "Alice leads sales"
// share their meaningful tokens.
const STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'for',
  'from',
  'has',
  'have',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'to',
  'was',
  'were',
  'with',
  'you',
  'your',
]);

export type WriteClassification = 'create' | 'reinforce' | 'supersede' | 'coexist';

export interface WriteAuthorityDecision {
  readonly classification: WriteClassification;
  /** The active item targeted by a reinforce/supersede (null for create/coexist). */
  readonly targetId: string | null;
  /** Normalized-token overlap [0,1] against the target (0 when no target). */
  readonly similarity: number;
  /** Whether the draft carried an explicit correction signal. */
  readonly correction: boolean;
}

/**
 * What §D11 masking did to the draft on its way to the row. Reported because the
 * mask silently changes the thing the caller asked to store: without this, every
 * caller downstream is entitled to believe the row matches the request, and one
 * of them (the assistant composing the turn) says so out loud.
 *
 * `patterns` carries pattern NAMES only, never the matched text — the same
 * discipline `containsSensitiveData` keeps, so reporting a leak cannot itself
 * become one.
 */
export interface MemoryWriteRedaction {
  readonly applied: boolean;
  readonly patterns: readonly string[];
}

export interface WriteAuthorityResult {
  readonly decision: WriteAuthorityDecision;
  /** The row created/reinforced/replaced (the terminal active row). */
  readonly item: MemoryItem;
  /** What this write masked before classifying and storing. */
  readonly redaction: MemoryWriteRedaction;
}

const NO_REDACTION: MemoryWriteRedaction = Object.freeze({
  applied: false,
  patterns: Object.freeze([]),
});

export type WriteAuthorityError = { readonly kind: 'memory_failed'; readonly message: string };

export interface ApplyMemoryWriteOptions {
  /** Caller-stamped clock (house rule: no Date.now in this layer). */
  readonly now: number;
  /** When true, force a create even if similar items exist (page-create path). */
  readonly forceCreate?: boolean;
  /** Override correction detection (page edits are not conversational corrections). */
  readonly correctionOverride?: boolean;
}

/** Normalize free text into a set of lowercase content tokens (stopwords pruned). */
export function normalizeTokens(value: string): ReadonlySet<string> {
  const tokens = value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
  return new Set(tokens);
}

/**
 * Symmetric normalized-token overlap (Jaccard): |A ∩ B| / |A ∪ B|. Returns 0
 * when either side has no content tokens so empty/near-empty drafts never
 * spuriously match.
 */
export function tokenOverlap(left: string, right: string): number {
  const a = normalizeTokens(left);
  const b = normalizeTokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Detect an explicit correction signal in draft content. */
export function hasCorrectionSignal(content: string): boolean {
  return CORRECTION_PATTERNS.some((pattern) => pattern.test(content));
}

/**
 * Classify a draft against the active same-namespace items. Pure: no store
 * calls, no clock. `activeItems` should already be scoped to the draft's
 * namespace and active/non-superseded.
 */
export function classifyWrite(
  draft: MemoryItemDraft,
  activeItems: readonly MemoryItem[],
  options: { readonly forceCreate?: boolean; readonly correctionOverride?: boolean } = {}
): WriteAuthorityDecision {
  const correction = options.correctionOverride ?? hasCorrectionSignal(draft.content);

  if (options.forceCreate) {
    return { classification: 'create', targetId: null, similarity: 0, correction };
  }

  // Find the most similar active item once; reuse for every branch.
  let best: { item: MemoryItem; similarity: number } | null = null;
  for (const item of activeItems) {
    const similarity = tokenOverlap(draft.content, item.content);
    if (best === null || similarity > best.similarity) {
      best = { item, similarity };
    }
  }

  if (best === null || best.similarity < COEXIST_SIMILARITY_THRESHOLD) {
    // Nothing meaningfully related ⇒ create. A correction with no similar
    // target also lands here (there is nothing to supersede).
    return {
      classification: 'create',
      targetId: null,
      similarity: best?.similarity ?? 0,
      correction,
    };
  }

  if (correction && best.similarity >= CORRECTION_SIMILARITY_THRESHOLD) {
    return {
      classification: 'supersede',
      targetId: best.item.id,
      similarity: best.similarity,
      correction,
    };
  }

  if (best.similarity >= REINFORCE_SIMILARITY_THRESHOLD) {
    // Near-identical restatement, no correction ⇒ reinforce the existing row.
    return {
      classification: 'reinforce',
      targetId: best.item.id,
      similarity: best.similarity,
      correction,
    };
  }

  // Related but distinct, no correction ⇒ keep both.
  return {
    classification: 'coexist',
    targetId: null,
    similarity: best.similarity,
    correction,
  };
}

/**
 * The one apply function. Reads the draft's active namespace, classifies, and
 * materializes the outcome through the store. Callers stamp `now`; ids are
 * minted by the store. Errors from the store are wrapped in a closed envelope
 * so no store-internal detail leaks to callers.
 */
export async function applyMemoryWrite(
  store: MemoryStorePort,
  rawDraft: MemoryItemDraft,
  options: ApplyMemoryWriteOptions
): Promise<Result<WriteAuthorityResult, WriteAuthorityError>> {
  try {
    const { draft, redaction } = redactDraftContent(rawDraft);
    const activeItems = options.forceCreate
      ? []
      : await store.listByScope(draft.scope, { activeOnly: true });
    const decision = classifyWrite(draft, activeItems, {
      ...(options.forceCreate !== undefined ? { forceCreate: options.forceCreate } : {}),
      ...(options.correctionOverride !== undefined
        ? { correctionOverride: options.correctionOverride }
        : {}),
    });

    switch (decision.classification) {
      case 'reinforce': {
        const item = await store.reinforce(decision.targetId as string, options.now, {
          confidence: draft.confidence,
        });
        // A reinforce mints no row, so the mask leaves no trace anywhere the
        // caller can inspect. It is reported all the same: the draft that
        // arrived still carried a credential the caller believes it stored.
        return ok({ decision, item, redaction });
      }
      case 'supersede': {
        const { replacement } = await store.supersede(decision.targetId as string, draft);
        return ok({ decision, item: replacement, redaction });
      }
      case 'create':
      case 'coexist': {
        const item = await store.write(draft);
        return ok({ decision, item, redaction });
      }
    }
  } catch (cause) {
    return err({
      kind: 'memory_failed',
      message: cause instanceof Error ? cause.message : 'memory write failed',
    });
  }
}

/**
 * Mask secret-like substrings in a draft's durable content (§D11). Returns the
 * draft unchanged when nothing matched, so the common path allocates nothing.
 * The masker is idempotent, so a draft promoted from already-scrubbed evidence
 * passes through untouched — and reports no redaction, because THIS write masked
 * nothing.
 */
function redactDraftContent(draft: MemoryItemDraft): {
  readonly draft: MemoryItemDraft;
  readonly redaction: MemoryWriteRedaction;
} {
  const outcome = redactSensitiveDetailed(draft.content);
  if (!outcome.redacted) return { draft, redaction: NO_REDACTION };
  return {
    draft: { ...draft, content: outcome.value },
    redaction: { applied: true, patterns: outcome.patterns },
  };
}

/** Namespace of a draft (exported for callers that group by namespace). */
export function draftNamespace(draft: MemoryItemDraft): string {
  return memoryNamespace(draft.scope);
}
