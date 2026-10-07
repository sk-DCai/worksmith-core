import { describe, expect, it } from 'vitest';
import { compareCost } from '../../../memory/__tests__/cost-ratio.js';
import {
  findMatchingLines,
  looksBinary,
  looksLikeARegex,
  matchesGlob,
} from '../search-matching.js';

describe('matchesGlob', () => {
  // gitignore/ripgrep convention: a pattern with no separator is about the file
  // NAME, so `*.md` finds markdown anywhere in the subtree without the model
  // having to know how deep it is.
  it('matches a separator-free pattern against the base name at any depth', () => {
    expect(matchesGlob('*.md', 'brief.md')).toBe(true);
    expect(matchesGlob('*.md', 'spring/deep/brief.md')).toBe(true);
    expect(matchesGlob('brief.md', 'spring/brief.md')).toBe(true);
    expect(matchesGlob('*.md', 'spring/brief.txt')).toBe(false);
  });

  // With a separator the pattern is about the whole relative path, so it can be
  // anchored — otherwise there is no way to say "only the ones directly here".
  it('matches a pattern containing a separator against the relative path', () => {
    expect(matchesGlob('spring/*.md', 'spring/brief.md')).toBe(true);
    expect(matchesGlob('spring/*.md', 'summer/brief.md')).toBe(false);
  });

  it('does not let a single star cross a separator', () => {
    expect(matchesGlob('spring/*.md', 'spring/deep/brief.md')).toBe(false);
  });

  it('lets a double star cross separators', () => {
    expect(matchesGlob('spring/**/*.md', 'spring/deep/down/brief.md')).toBe(true);
    expect(matchesGlob('**/brief.md', 'spring/deep/brief.md')).toBe(true);
  });

  it('matches a single character with ? but never a separator', () => {
    expect(matchesGlob('?rief.md', 'brief.md')).toBe(true);
    expect(matchesGlob('a?c', 'a/c')).toBe(false);
  });

  /**
   * The reason this matcher is hand-written rather than compiled to a RegExp.
   * `a*a*a*…b` against a long non-matching run is the textbook catastrophic
   * backtrack; a two-pointer wildcard match is O(n·m) and cannot blow up. A
   * model-supplied pattern reaches this function directly, so "the tool hangs"
   * has to be unreachable rather than unlikely.
   */
  it('answers a backtracking-bait pattern promptly instead of hanging', () => {
    const pattern = `${'a*'.repeat(40)}b`;
    const subject = 'a'.repeat(400);
    expect(matchesGlob(pattern, subject)).toBe(false);
    // Judged by cost against a quarter of the subject, not by a wall clock a
    // busy gate can blow (cost-ratio.ts): four times the subject costs at most
    // about four times as much here; a backtracker's cost grows far faster.
    const match = (name: string) => () => {
      for (let index = 0; index < 50; index += 1) matchesGlob(pattern, name);
    };
    const cost = compareCost(match(subject), match('a'.repeat(100)), { ratio: 8 });
    expect(cost.subjectMs).toBeLessThan(cost.limitMs);
  });

  it('treats an empty pattern as matching nothing', () => {
    expect(matchesGlob('', 'brief.md')).toBe(false);
  });
});

describe('findMatchingLines', () => {
  const text = 'alpha\nbeta TODO here\ngamma\nTODO again\n';
  const options = { caseSensitive: true, maxMatches: 10, maxLineChars: 240 };

  it('reports 1-based line numbers and the matching line', () => {
    expect(findMatchingLines(text, 'TODO', options)).toEqual({
      matches: [
        { line: 2, text: 'beta TODO here' },
        { line: 4, text: 'TODO again' },
      ],
      totalMatches: 2,
    });
  });

  // The cap bounds what is RETURNED; the count is still the truth, so the model
  // is never told a file has one hit when it has ninety (the fs.list contract,
  // one level down).
  it('caps the returned matches while still counting them all', () => {
    const result = findMatchingLines(text, 'TODO', { ...options, maxMatches: 1 });
    expect(result.matches).toEqual([{ line: 2, text: 'beta TODO here' }]);
    expect(result.totalMatches).toBe(2);
  });

  it('honours case sensitivity in both directions', () => {
    expect(findMatchingLines(text, 'todo', options).totalMatches).toBe(0);
    expect(findMatchingLines(text, 'todo', { ...options, caseSensitive: false }).totalMatches).toBe(
      2
    );
  });

  // A minified bundle is one line of a million characters. Returning it whole
  // would spend the model's whole context proving a single hit.
  it('truncates an overlong matching line', () => {
    const long = `${'x'.repeat(1_000)}NEEDLE${'y'.repeat(1_000)}`;
    const result = findMatchingLines(long, 'NEEDLE', { ...options, maxLineChars: 40 });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.text.length).toBeLessThanOrEqual(41);
    expect(result.matches[0]?.text).toContain('…');
  });

  it('strips the carriage return from CRLF lines', () => {
    expect(findMatchingLines('a\r\nTODO\r\n', 'TODO', options).matches).toEqual([
      { line: 2, text: 'TODO' },
    ]);
  });

  // A line counts ONCE however many times the text occurs in it: the unit the
  // model acts on is "go look at this line", not "there were four of them".
  it('counts a line once however many occurrences it holds', () => {
    expect(findMatchingLines('TODO TODO TODO\n', 'TODO', options).totalMatches).toBe(1);
  });

  it('finds nothing in empty text', () => {
    expect(findMatchingLines('', 'TODO', options)).toEqual({ matches: [], totalMatches: 0 });
  });
});

describe('looksBinary', () => {
  /**
   * F-44: a viewer painted a PNG as a grid of `\x89PNG`/`IHDR`. Decoding bytes
   * as UTF-8 does not lose the two signals that say "this is not text" — a NUL
   * survives decoding intact, and every invalid sequence becomes U+FFFD — so
   * the sniff still works on the decoded string the read port returns.
   */
  it('detects a NUL byte the way git does', () => {
    expect(looksBinary('PNG\r\n\n\u0000\u0000\u0000\rIHDR')).toBe(true);
  });

  it('detects a high density of replacement characters', () => {
    expect(looksBinary(`${'\uFFFD'.repeat(50)}text`)).toBe(true);
  });

  it('leaves ordinary prose and accented text alone', () => {
    expect(looksBinary('# Heading\n\nthe café brief, naïve and fine.\n')).toBe(false);
    expect(looksBinary('')).toBe(false);
  });

  // A NUL past the sniff window is not worth reading a whole file to find, and
  // a file whose first 8k is clean text is text for our purposes.
  it('only sniffs the head of the file', () => {
    expect(looksBinary(`${'a'.repeat(20_000)}\u0000`)).toBe(false);
  });
});

describe('looksLikeARegex', () => {
  /**
   * The one real hazard of a literal-only search: the model sends `\bfoo\b`,
   * gets zero hits, and concludes the text is absent. This predicate only ever
   * adds a sentence to an EMPTY result, so it can afford to be suggestive
   * without ever blocking a legitimate literal.
   */
  it('recognises the shapes a model reaches for when it thinks it has a regex', () => {
    expect(looksLikeARegex('.*foo')).toBe(true);
    expect(looksLikeARegex('\\bfoo\\b')).toBe(true);
    expect(looksLikeARegex('^foo')).toBe(true);
    expect(looksLikeARegex('foo$')).toBe(true);
    expect(looksLikeARegex('\\d+')).toBe(true);
  });

  it('leaves ordinary literals alone', () => {
    expect(looksLikeARegex('file.md')).toBe(false);
    expect(looksLikeARegex('a * b')).toBe(false);
    expect(looksLikeARegex('TODO')).toBe(false);
    expect(looksLikeARegex('price$99')).toBe(false);
  });
});
