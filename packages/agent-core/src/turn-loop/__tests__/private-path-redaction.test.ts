import { describe, expect, it } from 'vitest';

import {
  PRIVATE_PATH_PLACEHOLDER,
  PRIVATE_PATH_ROOTS,
  redactPrivatePaths,
  redactPrivatePathsInline,
} from '../private-path-redaction.js';

describe('the private-path matcher', () => {
  it('treats every listed root as private, as a whole value and inline', () => {
    for (const root of PRIVATE_PATH_ROOTS) {
      expect(redactPrivatePaths(`/${root}/a b/c d.txt`)).toBe(PRIVATE_PATH_PLACEHOLDER);
      expect(redactPrivatePathsInline(`see /${root}/a b/c d.txt now`)).toBe(
        `see ${PRIVATE_PATH_PLACEHOLDER} now`
      );
    }
  });

  it('keeps a macOS screenshot name whole, narrow no-break space and all', () => {
    expect(
      redactPrivatePathsInline(
        'saved /Users/jo/Desktop/Screenshot 2026-09-26 at 10.00.00\u202fAM.png ok'
      )
    ).toBe(`saved ${PRIVATE_PATH_PLACEHOLDER} ok`);
  });

  it('does not treat a word ending in a letter-colon as a drive', () => {
    expect(redactPrivatePathsInline('status:/ok and data:/x')).toBe('status:/ok and data:/x');
  });

  it('only hides a whole value that is one line', () => {
    expect(redactPrivatePaths('/tmp/a b.txt\nlisted 3 files')).toBe(
      `${PRIVATE_PATH_PLACEHOLDER}\nlisted 3 files`
    );
  });

  it('never leaks the tail of a long unbroken path past the inline cap', () => {
    const long = `/Users/jo/${'a'.repeat(2_000)}.txt`;
    expect(redactPrivatePathsInline(`x ${long} y`)).toBe(`x ${PRIVATE_PATH_PLACEHOLDER} y`);
  });

  it('caps the space-crossing part of one match at 1,024 characters', () => {
    const words = 'word '.repeat(300);
    const value = `x /Users/jo/${words}end.txt`;
    const redacted = redactPrivatePathsInline(value, 'prose');
    // The extension found no boundary inside the cap, so it stops at the first run.
    expect(redacted.startsWith(`x ${PRIVATE_PATH_PLACEHOLDER} word`)).toBe(true);
    // A record has no end to stop at either, so it hides on to the next hard stop.
    expect(redactPrivatePathsInline(`${value}\nnext`, 'record')).toBe(
      `x ${PRIVATE_PATH_PLACEHOLDER}\nnext`
    );
  });

  it('returns the same string when there is nothing to hide', () => {
    const value = 'Coffee Cart Sales Tracker.xlsx';
    expect(redactPrivatePaths(value)).toBe(value);
  });
});
