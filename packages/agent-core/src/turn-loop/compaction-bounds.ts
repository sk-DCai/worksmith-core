// REPEATED COMPACTION, BOUNDED (L5d, verification J4).
//
// THE BALLOON, AND WHY THE EXISTING GUARDS DO NOT CATCH IT.
//
// `buildCheckpoint` stores the ASSEMBLED surface, so the summary message becomes
// message 0 of the next step's `messages`. The step after that compacts a region
// that CONTAINS the previous summary, and `COMPACTION_INSTRUCTION` asks the
// model to consolidate rather than copy it forward — an instruction, which is to
// say a request, not a bound.
//
// The strict shrink guard in `turn-compaction.ts` does not close this: it only
// asks whether the summary is smaller than the region it replaces, and the
// region grows every cycle. Summary 1 at 2 000 tokens replacing 40 000 passes;
// summary 2 at 9 000 replacing 60 000 passes; summary 3 at 20 000 replacing
// 90 000 passes. Every individual compaction shrinks the surface and the
// summary still triples, until the "compacted" prompt is mostly a summary of
// summaries and the retained tail is squeezed out of a window that never grew.
//
// So the summary gets a ceiling of its own, priced against the window rather
// than against the region. A model that overshoots is TRUNCATED, not refused:
// refusing means no compaction at all on a surface that has already been
// measured as too big, which is the strictly worse failure. The cut lands on a
// section boundary where one exists, because `COMPACTION_INSTRUCTION` emits a
// fixed section list and severing it mid-section produces a checkpoint whose
// last claim is half a sentence.

import { estimateMessageTokens } from './token-estimate.js';

/** Fraction of the model's window one summary may occupy. */
export const SUMMARY_CEILING_RATIO = 0.05;
/** A summary is never squeezed below this, however small the window. */
export const MIN_SUMMARY_CEILING_TOKENS = 1_000;
/** …and never allowed past this, however large. */
export const MAX_SUMMARY_CEILING_TOKENS = 8_000;

/** Appended when a summary was cut, so the next reader knows it is partial. */
export const SUMMARY_TRUNCATION_MARKER =
  '\n\n_(checkpoint truncated to its size ceiling; earlier sections above are complete)_';

/** The ceiling for one model's window. */
export function summaryCeilingTokens(contextLimitTokens: number): number {
  return Math.min(
    MAX_SUMMARY_CEILING_TOKENS,
    Math.max(MIN_SUMMARY_CEILING_TOKENS, Math.floor(contextLimitTokens * SUMMARY_CEILING_RATIO))
  );
}

export interface BoundedSummary {
  readonly text: string;
  readonly truncated: boolean;
}

const tokensOf = (text: string): number => estimateMessageTokens([{ role: 'user', content: text }]);

/**
 * Cut `text` down to `ceilingTokens`, preferring a Markdown section boundary.
 *
 * The search walks section headings from the end, because the sections
 * `COMPACTION_INSTRUCTION` emits are ordered most-load-bearing first (Primary
 * Request, then concepts, then files) and dropping from the tail loses the least.
 * With no heading that fits, a paragraph break is the next-best seam and a hard
 * slice the last resort — a checkpoint cut mid-word is still worth more than no
 * checkpoint.
 */
export function boundSummaryText(text: string, ceilingTokens: number): BoundedSummary {
  const trimmed = text.trim();
  if (tokensOf(trimmed) <= ceilingTokens) return { text: trimmed, truncated: false };
  // The marker is part of what has to fit, so the body is measured against a
  // ceiling reduced by it rather than pushed over the line by its own notice.
  const bodyCeiling = Math.max(1, ceilingTokens - tokensOf(SUMMARY_TRUNCATION_MARKER));
  const body = cutToBudget(trimmed, bodyCeiling);
  return { text: `${body}${SUMMARY_TRUNCATION_MARKER}`, truncated: true };
}

function cutToBudget(text: string, budgetTokens: number): string {
  for (const boundary of ['\n## ', '\n\n', '\n']) {
    const cut = lastFittingBoundary(text, boundary, budgetTokens);
    if (cut !== null) return cut;
  }
  // 4 characters per token is the estimator's own rule (`token-estimate.ts`);
  // reusing it keeps the hard slice measured by the same yardstick as the test.
  return text.slice(0, Math.max(1, budgetTokens * 4)).trimEnd();
}

function lastFittingBoundary(text: string, boundary: string, budgetTokens: number): string | null {
  let index = text.lastIndexOf(boundary);
  while (index > 0) {
    const candidate = text.slice(0, index).trimEnd();
    if (candidate.length > 0 && tokensOf(candidate) <= budgetTokens) return candidate;
    index = text.lastIndexOf(boundary, index - 1);
  }
  return null;
}
