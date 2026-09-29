import { describe, expect, it } from 'vitest';
import {
  hasHighNgramRepetition,
  isMemoryContentEligible,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_REPETITION_MIN_NGRAMS,
} from '../content-quality.js';

describe('memory content quality boundaries', () => {
  it('accepts the maximum length and rejects the next character', () => {
    const source = Array.from({ length: MEMORY_CONTENT_MAX_CHARS }, (_, index) => `word${index}`)
      .join(' ')
      .slice(0, MEMORY_CONTENT_MAX_CHARS)
      .replace(/\s$/u, 'x');
    expect(isMemoryContentEligible(source)).toBe(true);
    expect(isMemoryContentEligible(`${source}x`)).toBe(false);
  });

  it('rejects at the duplicate trigram ratio but accepts immediately below it', () => {
    // Ten tokens yield eight trigrams. The first has four unique trigrams
    // (50% duplicates); the second has five (37.5% duplicates).
    expect(hasHighNgramRepetition('a a a a a a a b a a')).toBe(true);
    expect(hasHighNgramRepetition('a a a a a a b a a c')).toBe(false);
  });

  it('does not judge a word-trigram sample below the minimum sample size', () => {
    const tokens = Array.from({ length: MEMORY_REPETITION_MIN_NGRAMS + 1 }, () => 'repeat').join(
      ' '
    );
    expect(hasHighNgramRepetition(tokens)).toBe(false);
  });

  it('catches long single-token repetition without rejecting concise facts', () => {
    expect(hasHighNgramRepetition('x'.repeat(100))).toBe(true);
    expect(isMemoryContentEligible('2FA')).toBe(true);
  });

  // CL-842: a bare pointer word is never a durable statement, whichever writer
  // produced it.
  it.each([
    'that',
    'That.',
    'this',
    'it',
    'all that',
    'those!',
    ' These ',
    'the',
  ])('rejects pronoun- or determiner-only content %j', (content) => {
    expect(isMemoryContentEligible(content)).toBe(false);
  });

  it('keeps short facts that merely contain a pronoun', () => {
    expect(isMemoryContentEligible('it opens at 7am')).toBe(true);
    expect(isMemoryContentEligible('That shop closes early')).toBe(true);
  });
});
