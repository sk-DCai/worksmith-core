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
// Some stops also occur INSIDE real file names: `, `, `. ` before a capital, a
// double space, and a last name part with no `/` or `.ext` to end on ("open
// /Users/jo/My Documents"). Prose ends the path there, so a sentence around a
// path still reads (F-67). A record — error text, tool output, a receipt —
// treats them as tentative (PRIV-2): unless the path visibly ended, the match
// runs on to the next hard stop (a line break, a quote or backtick, a closer,
// the end), trading a few swallowed words for no leaked name.
//
// Both are linear (D-18): a root regex with no quantifier, then one bounded
// forward scan per root, and the next root search starts where the match
// ended. Every root ends with a separator, which is a boundary, so a scan that
// passes over a later root always consumes it. A character is examined at most
// twice: the root regex re-reads a scan's tail after an early end, and the
// visible-end check re-reads a few characters around it.

/**
 * How the inline form treats a stop that can also sit inside a file name:
 * `prose` ends the path there (PRIV-1); `record` hides on to the next hard stop
 * unless the path visibly ended (PRIV-2).
 */
export type InlinePathStops = 'prose' | 'record';

/** Counts the characters the path scans examine; tests use it to prove the scan linear. */
export interface PathScanMeter {
  steps: number;
}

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
/** Where a record's tentative match ends: nothing inside a file name looks like these. */
const HARD_STOP = /[\r\n\u2028\u2029"'`<>)\]}]/u;
/** Sentence punctuation that may follow a path without being part of its name. */
const TRAILING_PUNCTUATION = new Set([',', '.', ';', ':', '!', '?']);

/**
 * The value with every private path hidden: the whole value when it IS a path,
 * otherwise each path inside it ({@link redactPrivatePathsInline}).
 */
export function redactPrivatePaths(
  value: string,
  stops: InlinePathStops = 'record',
  meter: PathScanMeter = { steps: 0 }
): string {
  const trimmed = value.trim();
  if (
    trimmed.length <= MAX_WHOLE_VALUE_CHARS &&
    !LINE_BREAK.test(trimmed) &&
    LEADING_ROOT_PATTERN.test(trimmed)
  ) {
    return PRIVATE_PATH_PLACEHOLDER;
  }
  return redactPrivatePathsInline(value, stops, meter);
}

/** Each private path inside free text replaced by the placeholder; every other word kept. */
export function redactPrivatePathsInline(
  value: string,
  stops: InlinePathStops = 'record',
  meter: PathScanMeter = { steps: 0 }
): string {
  let output = '';
  let copied = 0;
  ROOT_PATTERN.lastIndex = 0;
  for (let root = ROOT_PATTERN.exec(value); root; root = ROOT_PATTERN.exec(value)) {
    const end = pathEnd(value, root.index, root.index + root[0].length, stops, meter);
    output += value.slice(copied, root.index) + PRIVATE_PATH_PLACEHOLDER;
    copied = end;
    ROOT_PATTERN.lastIndex = end;
  }
  ROOT_PATTERN.lastIndex = 0;
  return copied === 0 ? value : output + value.slice(copied);
}

/** Where the path that starts at `start` (its root ending at `rootEnd`) ends. */
function pathEnd(
  value: string,
  start: number,
  rootEnd: number,
  stops: InlinePathStops,
  meter: PathScanMeter
): number {
  let index = rootEnd;
  // The first space-free run is the path as the old rule saw it: always whole.
  while (index < value.length && isPathCharacter(value.charAt(index))) {
    meter.steps += 1;
    index += 1;
  }
  const scan = SPACES.has(value.charAt(index))
    ? extendAcrossSpaces(
        value,
        index,
        Math.min(value.length, start + MAX_INLINE_MATCH_CHARS),
        meter
      )
    : { end: index, stop: index };
  if (stops === 'prose' || endsVisibly(value, rootEnd, scan.end, meter)) return scan.end;
  // The scan stopped at nothing a record can trust: hide on to the next hard stop.
  let hardStop = scan.stop;
  while (hardStop < value.length && !HARD_STOP.test(value.charAt(hardStop))) {
    meter.steps += 1;
    hardStop += 1;
  }
  return hardStop;
}

/**
 * From the first space after a path, continue through path characters and
 * single spaces while the text still reads as one path. `end` is the LAST
 * clear boundary passed (or `from` when there was none); `stop` is where the
 * scan gave up.
 */
function extendAcrossSpaces(
  value: string,
  from: number,
  limit: number,
  meter: PathScanMeter
): { readonly end: number; readonly stop: number } {
  let end = from;
  let dot = -1;
  let index = from;
  while (index < limit) {
    meter.steps += 1;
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
  return { end, stop: index };
}

/**
 * Whether a record can trust `end` as where the path stops: the path is
 * followed by the end of the value, a line break or a delimiter, or it ends in
 * a `/` or a `.ext` and only sentence punctuation and a space come after it.
 * "…/report.pdf, then emailed it" ends visibly; "…/My Documents" and
 * "…/Invoice, March.pdf" do not.
 */
function endsVisibly(value: string, rootEnd: number, end: number, meter: PathScanMeter): boolean {
  let after = end;
  while (TRAILING_PUNCTUATION.has(value.charAt(after))) {
    meter.steps += 1;
    after += 1;
  }
  const next = value.charAt(after);
  if (next === '' || HARD_STOP.test(next)) return true;
  if (!WHITESPACE.test(next)) return false;
  // Step back over the punctuation or closer the first run swallowed ("report.pdf,").
  let last = end;
  while (last > rootEnd && isTrailingMark(value.charAt(last - 1))) {
    meter.steps += 1;
    last -= 1;
  }
  const character = value.charAt(last - 1);
  if (character === '/' || character === '\\') return true;
  let extensionStart = last;
  while (extensionStart > rootEnd && last - extensionStart <= MAX_EXTENSION_CHARS) {
    meter.steps += 1;
    if (!isAlnum(value.charAt(extensionStart - 1))) break;
    extensionStart -= 1;
  }
  const extension = last - extensionStart;
  return (
    extension >= 1 && extension <= MAX_EXTENSION_CHARS && value.charAt(extensionStart - 1) === '.'
  );
}

function isTrailingMark(character: string): boolean {
  return TRAILING_PUNCTUATION.has(character) || CLOSERS.has(character);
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
