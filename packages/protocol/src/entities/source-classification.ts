import {
  type SourceEligibility,
  type SourceKind,
  sourceEligibilitySchema,
  sourceKindSchema,
} from './inference-source.js';

/**
 * Reading a source row that predates W4.
 *
 * The migration is ADDITIVE — `kind` and `eligibility` are nullable, so every
 * row written before W4 has neither. Left to each caller, "what does null mean?"
 * gets answered differently in the picker, the admission gate and the ledger,
 * and the one that guesses wrong is a terms violation or a mis-priced dispatch.
 * So it is answered once, here, and it is answered CLOSED.
 */

/**
 * An unclassified row is treated as `api_key`: metered, and therefore PRICED.
 * The alternative default (`local_process`) would declare an unknown source
 * zero-cost by kind, which is the spend ledger's one bypass — a row nobody
 * classified would spend against no window at all.
 */
export const UNCLASSIFIED_SOURCE_KIND: SourceKind = 'api_key';

/**
 * An unclassified row is treated as `unrestricted`.
 *
 * This is the one place the fail-closed instinct points the other way, and it is
 * deliberate: every row that exists today is an API key or a local server the
 * user pasted themselves, and none of them is a subscription seat — no
 * subscription source can exist until its terms + conformance spike passes
 * (plan §7 W4, decision D-34b). Defaulting them to `interactive_only` would
 * refuse every existing routine on every existing key for a restriction none of
 * those keys carry. The restriction is only ever STAMPED, never inferred: an
 * `oauth_subscription` row cannot be created without an explicit eligibility
 * (see `requiresExplicitEligibility`).
 */
export const UNCLASSIFIED_SOURCE_ELIGIBILITY: SourceEligibility = 'unrestricted';

export interface StoredSourceClassification {
  readonly kind: SourceKind;
  readonly eligibility: SourceEligibility;
  /** True when the row carried neither attribute and both were defaulted. */
  readonly unclassified: boolean;
}

/** The one reader for a possibly-unclassified row. */
export function classifyStoredSource(row: {
  readonly kind: string | null;
  readonly eligibility: string | null;
}): StoredSourceClassification {
  const kind = sourceKindSchema.safeParse(row.kind);
  const eligibility = sourceEligibilitySchema.safeParse(row.eligibility);
  return {
    kind: kind.success ? kind.data : UNCLASSIFIED_SOURCE_KIND,
    eligibility: eligibility.success ? eligibility.data : UNCLASSIFIED_SOURCE_ELIGIBILITY,
    unclassified: !kind.success || !eligibility.success,
  };
}
