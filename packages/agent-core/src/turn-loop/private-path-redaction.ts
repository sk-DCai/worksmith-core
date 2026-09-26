// The one place that decides what a private path is and how much of it to hide
// (PRIV-1). The model-step sanitizer runs it over every non-prose string it
// projects (tool inputs and outputs, receipts, error text) and the provider
// failure log runs the inline form over provider error lines.
//
// The old rule was one regex whose trailing class stopped at the first space,
// so "/Users/jo/Work/Coffee Cart Sales Tracker.xlsx" was stored as
// "[REDACTED_PATH] Cart Sales Tracker.xlsx". Two forms replace it:
//
//   1. WHOLE VALUE — a value that starts with a private root (and is one line,
//      at most 4,096 chars) is a path argument or a path result, so all of it
//      becomes the placeholder.
//   2. INLINE — inside longer text, a match runs from a private root through
//      single spaces and ends at the LAST clear boundary: a folder separator,
//      a `.ext`, or the character before a closing quote or bracket. Ordinary
//      words after a path ("…report.csv and emailed it") stay.
//
// Both are linear (D-18): a root regex with no quantifier, then one bounded
// forward scan per root, and the next root search starts where the scan's
// match ended. Every root ends with a separator, which is a boundary, so a scan
// that passes over a later root always consumes it — no character is scanned
// by two roots.

/** What a private path is replaced with, everywhere. */
export const PRIVATE_PATH_PLACEHOLDER = '[REDACTED_PATH]';

/**
 * The private roots. A path is private when it starts with `/<root>/` for one
 * of these, with the home shorthand `~/`, or with a Windows drive (`C:\`,
 * `C:/`). A bare file name or a relative path is never private here: a listing
 * of names in a granted folder must still read.
 */
export const PRIVATE_PATH_ROOTS = [
  'Users',
  'home',
  'tmp',
  'var',
  'private',
  'etc',
  'opt',
  'root',
  'workspace',
  'Volumes',
  'mnt',
  'Library',
] as const;

const ROOT_SOURCE = [
  '(?<![A-Za-z])[A-Za-z]:[\\\\/]',
  `\\/(?:${PRIVATE_PATH_ROOTS.join('|')})\\/`,
  '(?<![\\w~])~\\/',
].join('|');
/** Module-level and stateful (`lastIndex`); only {@link redactPrivatePathsInline} drives it, synchronously. */
const ROOT_PATTERN = new RegExp(ROOT_SOURCE, 'gu');
const LEADING_ROOT_PATTERN = new RegExp(`^(?:${ROOT_SOURCE})`, 'u');

const MAX_WHOLE_VALUE_CHARS = 4_096;
/**
 * How far one inline match may run across spaces. The first space-free run is
 * always taken whole, as the old rule did, so a long unbroken path never leaks
 * its tail; only the space-crossing extension is capped.
 */
const MAX_INLINE_MATCH_CHARS = 1_024;
const MAX_EXTENSION_CHARS = 8;

/** Delimiters the old pattern already stopped at; each also ends the scan here. */
const HARD_STOPS = new Set(['"', "'", '`', '<', '>']);
/** Characters that close a quoted or bracketed path: the match may end just before one. */
const CLOSERS = new Set(['"', "'", '`', '>', ')', ']', '}']);
/** A single one of these may sit inside a file name (macOS puts U+202F in screenshot names). */
const SPACES = new Set([' ', '\u00a0', '\u202f']);
const ALNUM = /^[\p{L}\p{N}]$/u;
const UPPERCASE = /^\p{Lu}$/u;
const WHITESPACE = /^\s$/u;
const LINE_BREAK = /[\r\n\u2028\u2029]/u;

/**
 * The value with every private path hidden: the whole value when it IS a path,
 * otherwise each path inside it ({@link redactPrivatePathsInline}).
 */
export function redactPrivatePaths(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length <= MAX_WHOLE_VALUE_CHARS &&
    !LINE_BREAK.test(trimmed) &&
    LEADING_ROOT_PATTERN.test(trimmed)
  ) {
    return PRIVATE_PATH_PLACEHOLDER;
  }
  return redactPrivatePathsInline(value);
}

/** Each private path inside free text replaced by the placeholder; every other word kept. */
export function redactPrivatePathsInline(value: string): string {
  let output = '';
  let copied = 0;
  ROOT_PATTERN.lastIndex = 0;
  for (let root = ROOT_PATTERN.exec(value); root; root = ROOT_PATTERN.exec(value)) {
    const end = pathEnd(value, root.index, root.index + root[0].length);
    output += value.slice(copied, root.index) + PRIVATE_PATH_PLACEHOLDER;
    copied = end;
    ROOT_PATTERN.lastIndex = end;
  }
  ROOT_PATTERN.lastIndex = 0;
  return copied === 0 ? value : output + value.slice(copied);
}

/** Where the path that starts at `start` (its root ending at `rootEnd`) ends. */
function pathEnd(value: string, start: number, rootEnd: number): number {
  let index = rootEnd;
  // The first space-free run is the path as the old rule saw it: always whole.
  while (index < value.length && isPathCharacter(value.charAt(index))) index += 1;
  if (!SPACES.has(value.charAt(index))) return index;
  return extendAcrossSpaces(value, index, Math.min(value.length, start + MAX_INLINE_MATCH_CHARS));
}

/**
 * From the first space after a path, continue through path characters and
 * single spaces while the text still reads as one path, and return the LAST
 * clear boundary passed (or `from` when there was none).
 */
function extendAcrossSpaces(value: string, from: number, limit: number): number {
  let end = from;
  let dot = -1;
  let index = from;
  while (index < limit) {
    const character = value.charAt(index);
    if (SPACES.has(character)) {
      if (!continuesAfterSpace(value, index)) break;
      dot = -1;
      index += 1;
      continue;
    }
    if (!isPathCharacter(character)) {
      if (CLOSERS.has(character) && !isAlnum(value.charAt(index + 1))) end = index;
      break;
    }
    if (CLOSERS.has(character) && !isAlnum(value.charAt(index + 1))) end = index;
    index += 1;
    if (character === '/' || character === '\\') {
      end = index;
      dot = -1;
    } else if (character === '.') {
      dot = index - 1;
    } else if (!isAlnum(character)) {
      dot = -1;
    }
    const extension = index - dot - 1;
    if (dot >= 0 && extension >= 1 && extension <= MAX_EXTENSION_CHARS) {
      if (!isAlnum(value.charAt(index))) end = index;
    }
  }
  return end;
}

/** Whether a single space at `index` sits inside the path rather than after it. */
function continuesAfterSpace(value: string, index: number): boolean {
  const previous = value.charAt(index - 1);
  const next = value.charAt(index + 1);
  if (next === '' || SPACES.has(next) || !isPathCharacter(next)) return false;
  if (previous === ',') return false;
  if (previous === '.' && UPPERCASE.test(next)) return false;
  // Another path starts here: it gets its own match, and the word before it stays.
  return !startsRoot(value, index + 1);
}

function startsRoot(value: string, index: number): boolean {
  const character = value.charAt(index);
  if (character === '/' || character === '~') return true;
  return /^[A-Za-z]:[\\/]/u.test(value.slice(index, index + 3));
}

function isPathCharacter(character: string): boolean {
  return character !== '' && !HARD_STOPS.has(character) && !WHITESPACE.test(character);
}

function isAlnum(character: string): boolean {
  return ALNUM.test(character);
}
