/**
 * How far past the limit the segmenter reads. Whether a character boundary
 * falls at a position depends on the text before it and on the one code point
 * that starts there (Unicode UAX #29), so two code units past the limit are
 * enough for every boundary up to the limit to match the whole string's. The
 * extra room is headroom, and costs nothing that matters.
 */
const LOOKAHEAD_UNITS = 32;

let graphemes: Intl.Segmenter | undefined;

/**
 * Cuts `text` to at most `limit` UTF-16 code units without splitting a
 * user-perceived character (a grapheme cluster): a joined emoji such as a
 * family, a flag, a skin-tone emoji, or a letter with its combining accent is
 * kept whole or dropped whole, and the cut steps back to the start of whichever
 * character straddles the limit. The result is never longer than `limit`, and
 * it is empty when the first character alone is longer than that.
 *
 * Text that already fits comes back untouched. A longer text is segmented only
 * up to just past the limit, so the cost follows the limit, not the text.
 *
 * The shared cut behind `clampWireText` (@worksmith/db), `cutText` (the
 * renderer's `@/data/text-cut`) and `cutVendorText` (the managed API's
 * admission loader).
 */
export function cutToWholeCharacters(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return '';
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  // The prefix is longer than `limit`, so a character contains index `limit`,
  // and it starts at the last boundary at or before the limit.
  const straddling = graphemes.segment(text.slice(0, limit + LOOKAHEAD_UNITS)).containing(limit);
  return text.slice(0, straddling?.index ?? 0);
}
