import { z } from 'zod';

/**
 * WHO a remembered fact came from — the taint discriminator memory fencing needs
 * (implementation plan §3.2-13, §7 W0b item 10).
 *
 * WHY THIS EXISTS AT ALL. The audit's shorthand was that `sourceRefs.kind`
 * already carries the taint. It does not: `kind` classifies the source OBJECT
 * (`message | tool_call | result_ref | artifact | file_event | command_run |
 * saas_object | part`), not its AUTHOR. A user's own instruction and a hostile
 * web page both arrive as some `kind`, and one wrapper around the whole digest
 * would flatten them together. The distinction is *inferable* from the capture
 * path — the teach flow stamps `message`, the tool path stamps
 * `tool_call`/`result_ref` — but inference is not a security boundary, so the
 * discriminator is made first-class here and stored beside the evidence.
 *
 * THE THREE VALUES, in descending trust:
 *
 *  - `taught`   — the user said it, in their own turn or on the memory page.
 *                 The only origin the prompt may present unfenced.
 *  - `derived`  — the agent concluded it from material this workspace produced.
 *                 The BACKFILL default for rows written before this column
 *                 existed: it fences, and a pre-existing row cannot prove it was
 *                 taught.
 *  - `external` — it came from bytes somebody outside this workspace authored:
 *                 a fetched page, a SaaS record, a file the agent did not write.
 *
 * MONOTONIC (second review §6.10): provenance only ever goes DOWN. Anything
 * derived from several items inherits the LEAST-trusted contributor, so a
 * summarization or curation pass cannot launder an external claim into a taught
 * one by paraphrasing it. {@link leastTrustedProvenance} is that rule, written
 * once so no caller re-derives it.
 */
export const MEMORY_PROVENANCE_KINDS = ['taught', 'derived', 'external'] as const;

export const memoryProvenanceKindSchema = z.enum(MEMORY_PROVENANCE_KINDS);
export type MemoryProvenanceKind = z.infer<typeof memoryProvenanceKindSchema>;

/**
 * What a row whose provenance was never recorded is treated as.
 *
 * `derived` rather than `taught` because the backfill has to fail CLOSED: an
 * unlabelled row is one we cannot prove the user authored, and fencing a fact
 * the user did type costs a delimiter, while not fencing one an injection wrote
 * costs the whole boundary.
 */
export const DEFAULT_MEMORY_PROVENANCE_KIND: MemoryProvenanceKind = 'derived';

/**
 * Trust rank, ascending in DISTRUST: a larger number is less trusted. Exported
 * because the digest builder orders and groups by it; the numbers themselves are
 * an implementation detail nobody should persist.
 */
const PROVENANCE_DISTRUST: Readonly<Record<MemoryProvenanceKind, number>> = Object.freeze({
  taught: 0,
  derived: 1,
  external: 2,
});

/** True when the kind must be delimiter-fenced as untrusted prompt input. */
export function provenanceRequiresFencing(kind: MemoryProvenanceKind): boolean {
  return kind !== 'taught';
}

/**
 * The provenance a derived item inherits from its contributors — the monotonic
 * rule, applied. An empty contribution set is `external`: producing something
 * out of nothing is not a claim to trust, and answering `taught` there would be
 * the exact laundering this function exists to prevent.
 */
export function leastTrustedProvenance(
  kinds: Iterable<MemoryProvenanceKind>
): MemoryProvenanceKind {
  let worst: MemoryProvenanceKind | undefined;
  for (const kind of kinds) {
    if (worst === undefined || PROVENANCE_DISTRUST[kind] > PROVENANCE_DISTRUST[worst]) {
      worst = kind;
    }
  }
  return worst ?? 'external';
}
