import { describe, expect, it } from 'vitest';

import { compareCost } from '../../memory/__tests__/cost-ratio.js';
import { MAX_PATTERN_LENGTH, matchesPattern } from '../wildcard-matcher.js';

describe('matchesPattern', () => {
  it('matches an exact literal with no wildcards', () => {
    expect(matchesPattern('fs.write', 'fs.write')).toBe(true);
    expect(matchesPattern('fs.write', 'fs.read')).toBe(false);
  });

  it('treats a single star as any run of non-slash characters within a segment', () => {
    expect(matchesPattern('*.env', 'secrets.env')).toBe(true);
    expect(matchesPattern('src/*.ts', 'src/index.ts')).toBe(true);
    // star does not cross a slash boundary
    expect(matchesPattern('src/*.ts', 'src/nested/index.ts')).toBe(false);
  });

  it('treats a double star as any run of characters across slashes', () => {
    expect(matchesPattern('src/**', 'src/nested/deep/index.ts')).toBe(true);
    expect(matchesPattern('**/index.ts', 'a/b/c/index.ts')).toBe(true);
    expect(matchesPattern('**', 'anything/at/all')).toBe(true);
  });

  it('escapes regex metacharacters in literal runs', () => {
    // dots, parens, plus, brackets are literal, not regex operators
    expect(matchesPattern('a.b+c', 'a.b+c')).toBe(true);
    expect(matchesPattern('a.b+c', 'aXbYc')).toBe(false);
    expect(matchesPattern('file(1).txt', 'file(1).txt')).toBe(true);
    expect(matchesPattern('a[b]c', 'a[b]c')).toBe(true);
  });

  it('anchors the whole value (no partial matches)', () => {
    expect(matchesPattern('fs.write', 'fs.write.extra')).toBe(false);
    expect(matchesPattern('write', 'fs.write')).toBe(false);
  });

  it('matches the star against an empty run', () => {
    expect(matchesPattern('*', '')).toBe(true);
    expect(matchesPattern('a*b', 'ab')).toBe(true);
  });

  it('is case sensitive (documented behavior)', () => {
    expect(matchesPattern('fs.Write', 'fs.write')).toBe(false);
    expect(matchesPattern('*.ENV', 'secrets.env')).toBe(false);
  });

  it('memoizes compilation so repeated calls with the same pattern are stable', () => {
    // Same result across many calls; correctness invariant even when cached.
    for (let index = 0; index < 5; index += 1) {
      expect(matchesPattern('src/**/*.ts', 'src/a/b.ts')).toBe(true);
    }
    expect(matchesPattern('src/**/*.ts', 'other/a/b.ts')).toBe(false);
  });

  it('rejects pathologically long patterns with a safe non-match (ReDoS guard)', () => {
    const pathological = `${'*'.repeat(MAX_PATTERN_LENGTH + 1)}`;
    expect(matchesPattern(pathological, 'anything')).toBe(false);
  });

  it('matches interleaved double-star patterns in linear time (no catastrophic backtracking)', () => {
    // This is the real ReDoS vector: many `**` tokens interleaved with literals,
    // all comfortably under MAX_PATTERN_LENGTH, matched against a longish value
    // that fails to match. A backtracking `.*a.*a…` RegExp would hang here; the
    // linear glob engine must complete near-instantly.
    const pattern = '**a'.repeat(12); // 36 chars, well under the length bound
    const value = `${'b'.repeat(120)}X`; // never matches (no 'a', trailing 'X')

    const result = matchesPattern(pattern, value);

    expect(result).toBe(false);
    // Judged by cost against a quarter of the tokens, not by a wall clock a busy
    // gate can blow (cost-ratio.ts): four times the tokens cost about four times
    // as much here, and a backtracker's cost grows exponentially with them.
    const match = (tokens: string) => () => {
      for (let index = 0; index < 50; index += 1) matchesPattern(tokens, value);
    };
    const cost = compareCost(match(pattern), match('**a'.repeat(3)), { ratio: 8 });
    expect(cost.subjectMs).toBeLessThan(cost.limitMs);
  });

  it('still matches when the interleaved double-star pattern is satisfiable', () => {
    const pattern = '**a'.repeat(3); // requires at least three 'a's, crossing slashes
    expect(matchesPattern(pattern, 'x/a/y/a/z/a')).toBe(true);
    expect(matchesPattern(pattern, 'a/a')).toBe(false); // only two 'a's
  });

  it('rejects a pattern exactly one over the bound and accepts one at the bound', () => {
    expect(matchesPattern('a'.repeat(MAX_PATTERN_LENGTH), 'a'.repeat(MAX_PATTERN_LENGTH))).toBe(
      true
    );
    expect(matchesPattern('a'.repeat(MAX_PATTERN_LENGTH + 1), 'anything')).toBe(false);
  });

  it('defines empty pattern behavior: empty pattern matches only empty value', () => {
    expect(matchesPattern('', '')).toBe(true);
    expect(matchesPattern('', 'x')).toBe(false);
  });

  // --- Refutation vectors that the single-slot two-pointer glob got wrong. ---
  // Interleaved wildcards where a `**` must span slashes AND a trailing `*`/literal
  // must still match. The DP handles these; the old two-pointer returned false.
  it('matches interleaved double-star + single-star patterns across slashes (refutation vectors)', () => {
    expect(matchesPattern('**/*.ts', 'a/b/c.ts')).toBe(true);
    expect(matchesPattern('**/*', 'a/b/c')).toBe(true);
    expect(matchesPattern('**/*.env', 'a/b/secrets.env')).toBe(true);
  });

  it('handles multi-segment wildcard interleavings correctly', () => {
    expect(matchesPattern('src/**/*.ts', 'src/a/b/c/d.ts')).toBe(true);
    expect(matchesPattern('src/**/*.ts', 'src/a/b/c/d.js')).toBe(false);
    expect(matchesPattern('**/a/**/b/*', 'x/a/y/y2/b/c')).toBe(true);
    expect(matchesPattern('*/**/z', 'a/b/c/z')).toBe(true);
    expect(matchesPattern('*', 'a/b')).toBe(false);
  });

  it('completes a pathological interleaved pattern against a long non-matching value under budget', () => {
    // 10 `**a` tokens plus a literal tail, matched against a 200-char value that
    // never matches. A backtracking engine would blow up; the DP is O(T*V).
    const pattern = `${'**a'.repeat(10)}TAIL_LITERAL`;
    const value = 'b'.repeat(200); // no 'a', no tail -> non-match

    const result = matchesPattern(pattern, value);

    expect(result).toBe(false);
    // O(T*V): four times the value costs about four times as much, judged by
    // cost against a quarter of it rather than by a wall clock (cost-ratio.ts).
    const match = (subject: string) => () => {
      for (let index = 0; index < 50; index += 1) matchesPattern(pattern, subject);
    };
    const cost = compareCost(match(value), match('b'.repeat(50)), { ratio: 8 });
    expect(cost.subjectMs).toBeLessThan(cost.limitMs);
  });

  // --- Cross-check against a tiny, test-only reference recursive matcher. ---
  // Memoized recursion is exponential-safe only because these inputs are small;
  // it exists purely to independently confirm the production DP's verdicts.
  it('agrees with a reference recursive matcher across a spread of (pattern, value) pairs', () => {
    const referenceMatches = (pattern: string, value: string): boolean => {
      const memo = new Map<string, boolean>();
      // `pi`/`vi` are indices into pattern/value; the reference treats the raw
      // pattern grammar directly (`**` before `*`, `*` no-slash, `**` any).
      const go = (pi: number, vi: number): boolean => {
        const key = `${pi}:${vi}`;
        const cached = memo.get(key);
        if (cached !== undefined) return cached;

        let result: boolean;
        if (pi === pattern.length) {
          result = vi === value.length;
        } else if (pattern[pi] === '*' && pattern[pi + 1] === '*') {
          // `**`: consume the whole star run, then match zero-or-more of any char.
          let np = pi;
          while (pattern[np] === '*') np += 1;
          result = go(np, vi) || (vi < value.length && go(pi, vi + 1));
        } else if (pattern[pi] === '*') {
          // `*`: zero-or-more non-slash chars.
          result = go(pi + 1, vi) || (vi < value.length && value[vi] !== '/' && go(pi, vi + 1));
        } else {
          result = vi < value.length && pattern[pi] === value[vi] && go(pi + 1, vi + 1);
        }

        memo.set(key, result);
        return result;
      };
      return go(0, 0);
    };

    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['**/*.ts', 'a/b/c.ts'],
      ['**/*', 'a/b/c'],
      ['**/*.env', 'a/b/secrets.env'],
      ['src/**/*.ts', 'src/a/b/c/d.ts'],
      ['src/**/*.ts', 'src/a/b/c/d.js'],
      ['**/a/**/b/*', 'x/a/y/y2/b/c'],
      ['*/**/z', 'a/b/c/z'],
      ['*', 'a/b'],
      ['*', 'abc'],
      ['*.env', 'secrets.env'],
      ['src/*.ts', 'src/nested/index.ts'],
      ['**', 'anything/at/all'],
      ['a*b', 'ab'],
      ['a*b', 'aXXXb'],
      ['a**b', 'a/x/y/b'],
      ['fs.write', 'fs.write'],
      ['fs.write', 'fs.read'],
      ['**a', 'a'],
      ['**a**a', 'xax'],
      ['x/*/*/y', 'x/a/b/y'],
    ];

    for (const [pattern, value] of pairs) {
      expect(matchesPattern(pattern, value)).toBe(referenceMatches(pattern, value));
    }
  });
});
