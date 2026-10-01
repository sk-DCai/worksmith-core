import { describe, expect, it } from 'vitest';
import { BOUNDARY_MARKER, markerTolerant } from '../detection-view.js';

/**
 * TEXT-CUTS-RATCHET-1: `markerTolerant` rewrites a negated class `[^…]` by
 * cutting off its last code unit and adding the marker before a new `]`. That
 * last unit is always the class's own closing `]`, so an emoji as the class's
 * final member stays whole: the cut can never fall inside a surrogate pair.
 */
describe('markerTolerant keeps an emoji at the end of a negated class whole', () => {
  const CROISSANT = '\u{1F950}';
  const tolerant = markerTolerant(new RegExp(`Cafe[^${CROISSANT}]menu`, 'u'));

  it('writes a well-formed pattern with the emoji intact', () => {
    expect(tolerant.source).toContain(`${CROISSANT}`);
    expect(/[\uD800-\uDFFF]/u.test(tolerant.source)).toBe(false);
  });

  it('still refuses the emoji and the marker, and accepts anything else', () => {
    expect(tolerant.test(`Cafe${CROISSANT}menu`)).toBe(false);
    expect(tolerant.test(`Cafe${BOUNDARY_MARKER}menu`)).toBe(false);
    expect(tolerant.test('Cafe menu')).toBe(true);
    expect(tolerant.test(`Cafe-${BOUNDARY_MARKER}menu`)).toBe(true);
  });
});
