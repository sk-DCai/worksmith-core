// The matching engine behind `fs.search`, kept pure and separate from both the
// tool and the filesystem port. Nothing here touches disk or knows about
// grants: it takes a pattern and a string and answers. That is deliberate —
// these are the functions a hostile or careless pattern reaches first, so they
// are the ones that have to be provably bounded, and being pure is what makes
// that testable without a filesystem.

/** How much of a file is sniffed before deciding it is not text. */
const BINARY_SNIFF_CHARS = 8_000;

/**
 * Above this share of U+FFFD in the sniffed head, the "text" is decode debris.
 * Real prose in any language sits far below it; a handful of replacement
 * characters in an otherwise fine file is a mojibake byte, not a binary.
 */
const REPLACEMENT_DENSITY_LIMIT = 0.1;

const PATH_SEPARATOR = '/';

/**
 * True when the bytes behind this text were not text.
 *
 * F-44 was a viewer painting a PNG as a grid of `\x89PNG`/`IHDR`. The sniff runs
 * on the DECODED string rather than raw bytes because the read port hands back
 * UTF-8 — and neither signal is lost in the decode: a NUL survives it intact
 * (git's own heuristic, applied to the first 8k), and every byte sequence that
 * was not valid UTF-8 arrives as U+FFFD, which is a stronger tell than the raw
 * bytes ever were. What the decode costs is the chance to stop before reading,
 * and the caller's size cap already bounds that.
 */
export function looksBinary(text: string): boolean {
  const head = text.length > BINARY_SNIFF_CHARS ? text.slice(0, BINARY_SNIFF_CHARS) : text;
  if (head.length === 0) return false;
  if (head.includes('\u0000')) return true;
  let replacements = 0;
  for (let index = 0; index < head.length; index += 1) {
    if (head[index] === '\uFFFD') replacements += 1;
  }
  return replacements / head.length > REPLACEMENT_DENSITY_LIMIT;
}

/**
 * Whether a literal search text looks like the model meant it as a regular
 * expression. Used ONLY to add a sentence to an empty result — never to refuse
 * a search — so it is tuned for a low false-positive rate on ordinary code and
 * prose rather than for completeness. A bare `.`, `*`, `|` or `[` is far too
 * common in real text to mean anything here.
 */
export function looksLikeARegex(query: string): boolean {
  if (query.startsWith('^') || query.endsWith('$')) return true;
  if (query.includes('.*') || query.includes('.+')) return true;
  return /\\[bdwsBDWS]/u.test(query);
}

/** One line that contained the searched-for text. */
export interface LineMatch {
  /** 1-based, so it lines up with what an editor shows. */
  readonly line: number;
  /** The line itself, trimmed of its line ending and bounded in length. */
  readonly text: string;
}

export interface ContentMatches {
  readonly matches: readonly LineMatch[];
  /**
   * How many lines matched in the whole file, not how many were returned. The
   * cap bounds the payload; this keeps the count honest so the model is never
   * told a file holds one hit when it holds ninety.
   */
  readonly totalMatches: number;
}

export interface ContentMatchOptions {
  readonly caseSensitive: boolean;
  readonly maxMatches: number;
  readonly maxLineChars: number;
}

/**
 * Find the lines of `text` containing `query` as a LITERAL substring.
 *
 * Literal, not a pattern, and that is the pattern-safety decision rather than a
 * simplification. A model-supplied regular expression is the textbook
 * catastrophic-backtracking vector, and in single-threaded JavaScript a timeout
 * cannot rescue it: `RegExp.prototype.test` runs to completion inside one
 * synchronous call, so no timer fires until it has already hung the run. The
 * defenses that do work are a second engine or a worker thread, both of which
 * are a great deal of machinery to buy a feature the glob and a literal already
 * cover. `indexOf` is linear and cannot hang.
 *
 * A line counts once however many occurrences it holds: the unit the model acts
 * on is "go and look at this line".
 */
export function findMatchingLines(
  text: string,
  query: string,
  options: ContentMatchOptions
): ContentMatches {
  if (text.length === 0 || query.length === 0) return { matches: [], totalMatches: 0 };
  const haystack = options.caseSensitive ? text : text.toLowerCase();
  const needle = options.caseSensitive ? query : query.toLowerCase();
  const matches: LineMatch[] = [];
  let totalMatches = 0;
  let lineNumber = 0;
  let cursor = 0;

  // Scanning continues past the cap so `totalMatches` stays true; only the
  // collecting stops. The whole pass is one linear walk of the file.
  while (cursor <= text.length) {
    const lineEnd = haystack.indexOf('\n', cursor);
    const stop = lineEnd === -1 ? text.length : lineEnd;
    lineNumber += 1;
    if (haystack.lastIndexOf(needle, stop - needle.length) >= cursor) {
      totalMatches += 1;
      if (matches.length < options.maxMatches) {
        matches.push({
          line: lineNumber,
          text: boundLine(stripCarriageReturn(text.slice(cursor, stop)), options.maxLineChars),
        });
      }
    }
    if (lineEnd === -1) break;
    cursor = lineEnd + 1;
  }
  return { matches, totalMatches };
}

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/** A minified bundle is one line of a million characters; it is not an excerpt. */
function boundLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars)}…`;
}

/**
 * Match a grant-relative path against a glob.
 *
 * Grammar, deliberately small: `*` matches within one path segment, `**`
 * matches across segments, `?` matches one character that is not a separator,
 * everything else is literal. No character classes and no braces — every
 * addition is another way for a pattern to become expensive, and neither earns
 * its keep for "where is X".
 *
 * Following the gitignore/ripgrep convention, a pattern with no separator is
 * matched against the BASE NAME, so `*.md` finds markdown at any depth without
 * the model having to know how deep the tree is; a pattern containing one is
 * matched against the whole relative path, which is how it gets anchored.
 *
 * Hand-written rather than compiled to a RegExp because `a*a*a*…b` against a
 * long non-matching run is exactly the catastrophic backtrack a model-supplied
 * pattern could otherwise hang the run with. Both loops below are greedy with a
 * single restart point, which is O(n·m) and cannot blow up.
 */
export function matchesGlob(pattern: string, relativePath: string): boolean {
  if (pattern.length === 0) return false;
  const subject = pattern.includes(PATH_SEPARATOR) ? relativePath : baseNameOf(relativePath);
  return matchSegments(pattern.split(PATH_SEPARATOR), subject.split(PATH_SEPARATOR));
}

function baseNameOf(path: string): string {
  const cut = path.lastIndexOf(PATH_SEPARATOR);
  return cut === -1 ? path : path.slice(cut + 1);
}

/** Two-pointer wildcard match over path segments, with `**` as the wildcard. */
function matchSegments(pattern: readonly string[], subject: readonly string[]): boolean {
  let patternIndex = 0;
  let subjectIndex = 0;
  let starPattern = -1;
  let starSubject = 0;

  while (subjectIndex < subject.length) {
    const current = pattern[patternIndex];
    if (patternIndex < pattern.length && current === '**') {
      starPattern = patternIndex;
      starSubject = subjectIndex;
      patternIndex += 1;
      continue;
    }
    if (
      patternIndex < pattern.length &&
      current !== undefined &&
      matchWithinSegment(current, subject[subjectIndex] ?? '')
    ) {
      patternIndex += 1;
      subjectIndex += 1;
      continue;
    }
    if (starPattern === -1) return false;
    // Give the last `**` one more segment and resume from just after it.
    starSubject += 1;
    subjectIndex = starSubject;
    patternIndex = starPattern + 1;
  }
  while (pattern[patternIndex] === '**') patternIndex += 1;
  return patternIndex === pattern.length;
}

/** Two-pointer wildcard match within one segment, with `*` and `?`. */
function matchWithinSegment(pattern: string, subject: string): boolean {
  let patternIndex = 0;
  let subjectIndex = 0;
  let starPattern = -1;
  let starSubject = 0;

  while (subjectIndex < subject.length) {
    const current = pattern[patternIndex];
    if (patternIndex < pattern.length && current === '*') {
      starPattern = patternIndex;
      starSubject = subjectIndex;
      patternIndex += 1;
      continue;
    }
    if (patternIndex < pattern.length && (current === '?' || current === subject[subjectIndex])) {
      patternIndex += 1;
      subjectIndex += 1;
      continue;
    }
    if (starPattern === -1) return false;
    starSubject += 1;
    subjectIndex = starSubject;
    patternIndex = starPattern + 1;
  }
  while (pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}
