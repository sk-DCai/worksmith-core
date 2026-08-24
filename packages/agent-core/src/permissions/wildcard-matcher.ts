/**
 * Pure wildcard matcher for the permission engine (W3 §D3).
 *
 * Grammar (both a rule's `permission` and `pattern` fields use it):
 * - `*`  matches any run (including empty) of characters that are NOT `/`.
 * - `**` matches any run (including empty) of characters, crossing `/`.
 * - every other character is a literal (matched exactly, no metacharacter magic).
 *
 * Matching is whole-string anchored and case sensitive. Compilation is cached
 * per pattern string in a bounded cache.
 *
 * ReDoS: matching is performed by an ITERATIVE DYNAMIC PROGRAM over the grid of
 * (token index × value index), using a rolling 1-D boolean row. It runs in
 * O(tokens × value) time and O(value) space and is *structurally* incapable of
 * exponential behaviour — there is no recursion and no backtracking, so no
 * arrangement of interleaved wildcards can drive super-linear work. This both
 * fixes the catastrophic backtracking of the RegExp implementation AND the
 * correctness bug of the single-slot two-pointer glob, which mis-handled
 * interleaved wildcards (e.g. `**\/*.ts` vs `a/b/c.ts`). Patterns longer than
 * {@link MAX_PATTERN_LENGTH} are refused with a safe non-match so an untrusted
 * ruleset can never even allocate an over-large compiled form. The matcher never
 * throws.
 */

/** Patterns longer than this are refused; matching them always returns false. */
export const MAX_PATTERN_LENGTH = 512;

/**
 * A compiled pattern is a flat list of tokens. `literal` carries the exact run
 * of characters to match; `star`/`doubleStar` are the wildcard tokens.
 */
type Token =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'star' } // `*`  — run of non-`/`
  | { readonly kind: 'doubleStar' }; // `**` — run across `/`

/** Sentinel used in the cache for patterns that are refused (too long). */
const REJECTED = Symbol('rejected-pattern');

/**
 * Upper bound on distinct compiled patterns retained. Grant- and path-derived
 * patterns (later W3 slices) can produce an unbounded stream of distinct
 * strings — the pattern set is attacker-influenceable via grant paths — so a
 * bounded cache keeps memory flat. On overflow the whole cache is cleared (a
 * simple, allocation-free bound); the next matches recompile and repopulate.
 */
const MAX_CACHE_ENTRIES = 512;

const compiledCache = new Map<string, readonly Token[] | typeof REJECTED>();

/**
 * Parse a pattern into tokens. `**` is consumed before `*` so a double star is
 * never mis-parsed as two single stars. Consecutive literal characters are
 * coalesced into a single `literal` token so the matcher compares runs, not
 * characters. Adjacent wildcards are collapsed (`***` → `**`, `*` next to `**`
 * is subsumed by the `**`) so the token count is bounded by the pattern length
 * and no redundant tokens remain.
 */
function tokenize(pattern: string): Token[] {
  const tokens: Token[] = [];
  let literalRun = '';
  let index = 0;

  const flushLiteral = (): void => {
    if (literalRun.length > 0) {
      tokens.push({ kind: 'literal', value: literalRun });
      literalRun = '';
    }
  };

  while (index < pattern.length) {
    const char = pattern[index];

    if (char === '*') {
      flushLiteral();
      if (pattern[index + 1] === '*') {
        // `**` — collapse any longer run of stars that includes a double star
        // into a single doubleStar (crossing `/` subsumes non-crossing).
        while (pattern[index] === '*') index += 1;
        const last = tokens[tokens.length - 1];
        if (last?.kind !== 'doubleStar') tokens.push({ kind: 'doubleStar' });
        continue;
      }
      // single `*`
      index += 1;
      const last = tokens[tokens.length - 1];
      // `*` next to an existing `**` is subsumed by the `**`; two `*` collapse.
      if (last && (last.kind === 'star' || last.kind === 'doubleStar')) continue;
      tokens.push({ kind: 'star' });
      continue;
    }

    literalRun += char;
    index += 1;
  }

  flushLiteral();
  return tokens;
}

function compilePattern(pattern: string): readonly Token[] | typeof REJECTED {
  const cached = compiledCache.get(pattern);
  if (cached !== undefined) return cached;

  const compiled: readonly Token[] | typeof REJECTED =
    pattern.length > MAX_PATTERN_LENGTH ? REJECTED : tokenize(pattern);

  // Bounded cache: on overflow, clear the whole cache. The pattern set is
  // attacker-influenceable, so an unbounded memo Map is a memory-exhaustion
  // vector; a hard size cap with clear-on-overflow keeps memory flat.
  if (compiledCache.size >= MAX_CACHE_ENTRIES) compiledCache.clear();
  compiledCache.set(pattern, compiled);
  return compiled;
}

/**
 * Match a token list against a value with an iterative dynamic program.
 *
 * `dp[j]` after processing token `i` answers: "do the first `i` tokens match
 * the first `j` characters of `value`?" We roll one 1-D row forward per token,
 * so the whole scan is O(tokens × value) time and O(value) space with no
 * recursion and no backtracking — it cannot exhibit exponential blow-up.
 *
 * Transitions per token:
 * - literal `s`: token i matches value[0..j) iff token i-1 matched value[0..j-|s|)
 *   AND value ends with `s` at that offset. (A single forward shift.)
 * - `*`: matches a run of non-`/` chars. dp'[j] = dp[j] (consume nothing) OR
 *   (dp'[j-1] AND value[j-1] !== '/') (extend the run by one non-slash char).
 * - `**`: matches any run. dp'[j] = dp[j] OR dp'[j-1] (extend by any char).
 *
 * The `*`/`**` recurrences read dp'[j-1] (this same row, already-updated), which
 * is the standard trick for letting one wildcard span an arbitrary run in a
 * single left-to-right sweep.
 */
function matchTokens(tokens: readonly Token[], value: string): boolean {
  const valueLength = value.length;

  // dp over value positions 0..valueLength. Row for "zero tokens consumed":
  // only the empty prefix of value matches the empty prefix of the pattern.
  let dp = new Array<boolean>(valueLength + 1).fill(false);
  dp[0] = true;

  for (const token of tokens) {
    if (token.kind === 'literal') {
      const literal = token.value;
      const literalLength = literal.length;
      const next = new Array<boolean>(valueLength + 1).fill(false);
      // token i matches value[0..j) iff previous row matched value[0..j-len)
      // and value has `literal` sitting at offset j-len.
      for (let j = literalLength; j <= valueLength; j += 1) {
        if (dp[j - literalLength] && value.startsWith(literal, j - literalLength)) {
          next[j] = true;
        }
      }
      dp = next;
      continue;
    }

    if (token.kind === 'star') {
      const next = new Array<boolean>(valueLength + 1).fill(false);
      for (let j = 0; j <= valueLength; j += 1) {
        // Consume nothing more, or extend the star's run by one non-slash char.
        const extend = j > 0 && next[j - 1] === true && value[j - 1] !== '/';
        next[j] = dp[j] === true || extend;
      }
      dp = next;
      continue;
    }

    // doubleStar: extend the run by any character.
    const next = new Array<boolean>(valueLength + 1).fill(false);
    for (let j = 0; j <= valueLength; j += 1) {
      const extend = j > 0 && next[j - 1] === true;
      next[j] = dp[j] === true || extend;
    }
    dp = next;
  }

  // Whole-string anchoring: the full token list must match the full value.
  return dp[valueLength] === true;
}

/**
 * Returns true when `value` matches `pattern` under the wildcard grammar above.
 * A refused (too long) pattern always yields false — never an exception — so a
 * hostile ruleset degrades to "no match" (which the evaluator treats as ask).
 */
export function matchesPattern(pattern: string, value: string): boolean {
  const compiled = compilePattern(pattern);
  if (compiled === REJECTED) return false;
  return matchTokens(compiled, value);
}

/**
 * The SHAPE of a pattern under the grammar above: how much of it is literal and
 * how much is wildcard. It is the raw material the specificity scorer (W5)
 * ranks rules with, and it is computed from {@link tokenize} — the SAME parse
 * the matcher runs — rather than from a second scan of the string.
 *
 * That sharing is the point. A scorer with its own idea of where a `**` begins
 * would rank rules by a grammar the matcher does not implement, and the two
 * would disagree exactly where the pattern is unusual (`***`, `*` beside `**`,
 * a trailing star) — which is where a permission bug hides. Collapsing is
 * therefore already applied here: `***` is one `doubleStar`, and a `*` adjacent
 * to a `**` has been subsumed, so two patterns that MATCH identically also
 * SCORE identically.
 *
 * A pattern past {@link MAX_PATTERN_LENGTH} is refused by the matcher and can
 * never be a candidate, so its shape is reported as all-wildcard-no-literal —
 * the least specific thing a pattern can be, which is the safe direction for a
 * value that will never win anything.
 */
export interface PatternShape {
  /** Characters in `literal` tokens — the part of the pattern that is exact. */
  readonly literalLength: number;
  /** Count of `*` tokens (a run of non-`/` characters). */
  readonly starCount: number;
  /** Count of `**` tokens (a run crossing `/`). */
  readonly doubleStarCount: number;
}

const REFUSED_SHAPE: PatternShape = { literalLength: 0, starCount: 0, doubleStarCount: 1 };

export function patternShape(pattern: string): PatternShape {
  const compiled = compilePattern(pattern);
  if (compiled === REJECTED) return REFUSED_SHAPE;
  let literalLength = 0;
  let starCount = 0;
  let doubleStarCount = 0;
  for (const token of compiled) {
    if (token.kind === 'literal') literalLength += token.value.length;
    else if (token.kind === 'star') starCount += 1;
    else doubleStarCount += 1;
  }
  return { literalLength, starCount, doubleStarCount };
}
