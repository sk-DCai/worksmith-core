import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REPETITION_THRESHOLD,
  isRepetitionDominated,
  REPEATED_RESPONSE_REASON,
  REPETITION_DOMINATED_REASON,
  REPETITION_MIN_TEXT_LENGTH,
  RepetitionGuard,
} from '../repetition.js';

/** A 70-character fragment: longer than the 60-char repeat window. */
const FRAGMENT = 'I will now carefully re-check that same thing one more time for you.\n';

describe('isRepetitionDominated', () => {
  it('detects a fragment echoed until it dominates the response', () => {
    const looped = FRAGMENT.repeat(40);

    expect(looped.length).toBeGreaterThan(REPETITION_MIN_TEXT_LENGTH);
    expect(isRepetitionDominated(looped)).toBe(true);
  });

  it('detects a repeat that does not align to line boundaries', () => {
    const looped = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123'.repeat(40);

    expect(isRepetitionDominated(looped)).toBe(true);
  });

  it('is fail-open for short text', () => {
    expect(isRepetitionDominated('')).toBe(false);
    expect(isRepetitionDominated(FRAGMENT.repeat(2))).toBe(false);
  });

  it('leaves ordinary long prose alone', () => {
    const prose = varyingProse(400);

    expect(prose.length).toBeGreaterThan(REPETITION_MIN_TEXT_LENGTH);
    expect(isRepetitionDominated(prose)).toBe(false);
  });

  it('leaves a document with a few repeated headings alone', () => {
    const document = Array.from(
      { length: 8 },
      (_value, index) => `## Section\n\n${varyingProse(80, index)}\n`
    ).join('\n');

    expect(isRepetitionDominated(document)).toBe(false);
  });
});

const WORDS = [
  'grant',
  'ledger',
  'attempt',
  'suspend',
  'window',
  'catalog',
  'receipt',
  'digest',
  'transcript',
  'provider',
  'evidence',
  'checkpoint',
  'lease',
  'artifact',
  'routine',
  'memory',
  'approval',
  'stream',
] as const;

/** Deterministic prose with no 60-character span repeated anywhere. */
function varyingProse(wordCount: number, salt = 0): string {
  let seed = 7 + salt * 31;
  return Array.from({ length: wordCount }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return WORDS[seed % WORDS.length] as string;
  }).join(' ');
}

describe('RepetitionGuard', () => {
  it('trips immediately on a repetition-dominated response', () => {
    const guard = new RepetitionGuard();

    expect(guard.observe(FRAGMENT.repeat(40))).toBe(REPETITION_DOMINATED_REASON);
  });

  it('trips on consecutive identical responses across steps', () => {
    const guard = new RepetitionGuard();

    expect(DEFAULT_REPETITION_THRESHOLD).toBe(3);
    expect(guard.observe('still working on it')).toBeNull();
    expect(guard.observe('still working on it')).toBeNull();
    expect(guard.observe('still working on it')).toBe(REPEATED_RESPONSE_REASON);
  });

  it('ignores surrounding whitespace when comparing responses', () => {
    const guard = new RepetitionGuard(2);

    expect(guard.observe('same answer')).toBeNull();
    expect(guard.observe('  same answer\n')).toBe(REPEATED_RESPONSE_REASON);
  });

  it('clears the streak on a different response', () => {
    const guard = new RepetitionGuard();

    guard.observe('a');
    guard.observe('a');
    expect(guard.observe('b')).toBeNull();
    expect(guard.observe('b')).toBeNull();
    expect(guard.observe('b')).toBe(REPEATED_RESPONSE_REASON);
  });

  it('leaves blank responses to the empty-response guard', () => {
    const guard = new RepetitionGuard();

    expect(guard.observe('')).toBeNull();
    expect(guard.observe('   ')).toBeNull();
    expect(guard.observe('\n')).toBeNull();
  });

  it('refuses a threshold that would trip on a first response', () => {
    const guard = new RepetitionGuard(1);

    expect(guard.observe('once')).toBeNull();
    expect(guard.observe('once')).toBe(REPEATED_RESPONSE_REASON);
  });
});
