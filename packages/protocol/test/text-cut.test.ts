/**
 * TEXT-CUT-SHARED-1: the shared cut keeps whole user-perceived characters (grapheme
 * clusters), and reading only a bounded prefix past the limit gives the same cut
 * as segmenting the whole string.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cutToWholeCharacters } from '../src/index.js';

const FAMILY = '\u{1F469}\u{200D}\u{1F469}\u{200D}\u{1F467}'; // woman, woman, girl: 8 units
const UK_FLAG = '\u{1F1EC}\u{1F1E7}'; // 4 units
const E_ACUTE = 'e\u{301}'; // a letter and its combining accent: 2 units

/** The longest run of whole characters within `limit`, from the WHOLE string. */
function wholeStringCut(text: string, limit: number): string {
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  }).segment(text)) {
    if (index + segment.length > limit) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

afterEach(() => vi.restoreAllMocks());

describe('cutToWholeCharacters keeps whole characters', () => {
  it('returns text that fits untouched', () => {
    const name = `Corner Caf${E_ACUTE} ${FAMILY}`;
    expect(cutToWholeCharacters(name, name.length)).toBe(name);
    expect(cutToWholeCharacters('', 0)).toBe('');
  });

  it('drops a family emoji whole when the cut lands inside it', () => {
    const channel = `Bookings team ${FAMILY} rota`;
    const start = 'Bookings team '.length;
    for (let inside = 1; inside < FAMILY.length; inside++) {
      expect(cutToWholeCharacters(channel, start + inside)).toBe('Bookings team ');
    }
    expect(cutToWholeCharacters(channel, start + FAMILY.length)).toBe(`Bookings team ${FAMILY}`);
  });

  it('drops a flag whole when the cut lands between its two letters', () => {
    const cafe = `Tea Room ${UK_FLAG}${UK_FLAG} opening hours`;
    const start = 'Tea Room '.length;
    expect(cutToWholeCharacters(cafe, start + 2)).toBe('Tea Room ');
    expect(cutToWholeCharacters(cafe, start + 6)).toBe(`Tea Room ${UK_FLAG}`);
  });

  it('keeps a letter with its combining accent', () => {
    const cafe = `Caf${E_ACUTE} menu`;
    expect(cutToWholeCharacters(cafe, 4)).toBe('Caf');
    expect(cutToWholeCharacters(cafe, 5)).toBe(`Caf${E_ACUTE}`);
  });

  it('is empty when the first character alone is longer than the limit, or the limit is 0', () => {
    expect(cutToWholeCharacters(`${FAMILY} rota`, 4)).toBe('');
    expect(cutToWholeCharacters('Bookings', 0)).toBe('');
  });

  it('still cuts plain text at exactly the limit', () => {
    expect(cutToWholeCharacters('Weekly invoices', 6)).toBe('Weekly');
  });
});

describe('cutting from a bounded prefix gives the same cut as the whole string', () => {
  // Everyday text, heavy on joined characters. Each is followed by a long tail, so
  // for every limit the helper reads only a prefix while the reference reads it all.
  const TABLE = [
    `Corner Caf${E_ACUTE} ${FAMILY} team chat`,
    `Bookings ${UK_FLAG}\u{1F1EB}\u{1F1F7} London and Paris`,
    `${UK_FLAG.repeat(25)}\u{1F1EC} odd flag out`,
    `Thanks \u{1F44D}\u{1F3FD} see you Friday`,
    'Table 1\u{FE0F}\u{20E3} booked for two',
    `${FAMILY}\u{200D}\u{1F466}`.repeat(6),
    `Cr${E_ACUTE}pes of the day: a${'\u{301}'.repeat(80)} special`, // one 81-unit character
    '\u{1112}\u{1161}\u{11AB}\u{1100}\u{116E}\u{11A8} menu', // a café name in decomposed Hangul
    '\u{915}\u{948}\u{92B}\u{93C}\u{947} \u{915}\u{94D}\u{937} bookings', // café in Hindi, then a conjunct
    'line one\r\nline two\r\n',
    'lone \uD83D half \uDE00 halves',
  ];
  const TAIL = ` ${'and the weekly invoice run '.repeat(12)}`;

  it.each(TABLE)('matches the whole-string cut at every limit: %s', (start) => {
    const text = `${start}${TAIL}`;
    for (let limit = 0; limit <= start.length + 40; limit++) {
      expect(cutToWholeCharacters(text, limit), `limit ${limit}`).toBe(wholeStringCut(text, limit));
    }
  });
});

describe('a long text stays fast', () => {
  it('segments only a bounded prefix, however long the text', () => {
    const longText = `Corner Caf${E_ACUTE} ${FAMILY} `.repeat(200_000); // 4.4 million units
    const expected = wholeStringCut(longText.slice(0, 400), 120);
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');

    expect(cutToWholeCharacters(longText, 120)).toBe(expected);
    // The cost follows the limit: one segmentation, of a prefix just past it.
    expect(segment).toHaveBeenCalledTimes(1);
    expect(segment.mock.calls[0]?.[0].length).toBeLessThanOrEqual(120 + 32);
  });

  it('never segments text that already fits', () => {
    const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment');
    expect(cutToWholeCharacters(`Caf${E_ACUTE}`, 10)).toBe(`Caf${E_ACUTE}`);
    expect(segment).not.toHaveBeenCalled();
  });
});
