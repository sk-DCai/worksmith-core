// The DETECTION VIEW: the text as a reader sees it, for the secret patterns.
//
// A key pasted with an invisible character inside it (`sk-test-AB\u200BCD…`)
// looks whole on screen and is whole to whoever copies it back out, but the
// pattern set's character classes are ASCII, so the hidden character splits it
// into two halves that are each too short to match. The mask left it in the
// transcript and the credential gate never warned (LP2 and PC3, SECRET-MASK-2).
//
// So the patterns also run over a view with those characters taken out, and an
// index map carries every view match back to the ORIGINAL span it came from.
// The mask then replaces that whole original span, hidden characters included,
// while everything outside a match is emitted from the original untouched: the
// view decides WHAT is a secret, and never rewrites what is not.
//
// What the view removes or rewrites:
//   - format characters (Cf: ZWSP, ZWNJ, ZWJ, word joiner, soft hyphen, BOM,
//     bidi controls, tag characters) and every other default-ignorable code
//     point (variation selectors, the combining grapheme joiner, Hangul fillers);
//   - a combining mark sitting between two printable ASCII characters, which is
//     where an accent splits a key. An accented word only loses its accent in
//     the view, and only in that position (`Rene\u0301e` reads `Renee`, while
//     `Jose\u0301 ` keeps it); the output text is never changed by this;
//   - the no-break spaces, which become a plain space.
//
// What it keeps: a WORD BOUNDARY. A hidden character between two word
// characters is a break to `\b` in the text as typed, and the view must not
// take that away, or `Ref\u200Bsk-…` would read as one word and the key's leading
// `\b` would fail (PC7, SECRET-MASK-3). So each such gap holds one
// BOUNDARY_MARKER, and the view's patterns are derived copies that let the
// marker sit after any atom (`markerTolerant`): the character classes join
// across it, as they must for a split key, while `\b` still sees a break there.
// A boundary counts if either the view or the original has one. A word
// character here is what `\b` takes for one under the patterns' own `iu`
// flags, which includes the two letters that fold into ASCII (U+017F long s,
// U+212A Kelvin sign), so `Ref\u017F\u200BBearer …` keeps its break too.
//
// Only that marker-star ever consumes a marker. Every derived atom that could
// otherwise match one (a negated class, `.`, `\S`, `\W`, `\D`) is rewritten to
// exclude it, so each marker can be taken in exactly one way. When a class
// could take it too, an unclosed `"a<marker>a<marker>…` had 2^markers ways to
// fail, and 40 markers backtracked for about a day (Sol F1, SECRET-MASK-3 v1.1).
//
// Most text contains none of these characters, so `needsDetectionView` is one
// linear scan and the view is built only when it would drop something.

/**
 * Stands in the view for a hidden gap between two word characters. A Unicode
 * noncharacter, so it never occurs in text people exchange; one that does is
 * treated as hidden, so every marker in the view is one the view put there.
 */
export const BOUNDARY_MARKER = '\uFDD0';

/** The marker as regex source. */
const MARKER_SOURCE = '\\uFDD0';
/** Regex source for any number of markers, as `markerTolerant` puts after each atom. */
const MARKER_RUN = `${MARKER_SOURCE}*`;

/** Always invisible: format characters, the default-ignorable code points, the marker. */
const ALWAYS_HIDDEN = /^[\p{Cf}\p{DI}\uFDD0]$/u;
/** One maximal run of characters the view may remove or rewrite. */
const HIDDEN_RUN = /[\p{Cf}\p{DI}\p{M}\uFDD0\u00A0\u2007\u202F]+/gu;
/**
 * Would the view drop anything? No-break spaces alone do not count: `\s`
 * already matches them, so a view built only to make them plain would change
 * nothing a pattern sees (SECRET-MASK-3).
 */
const NEEDS_VIEW = /[\p{Cf}\p{DI}\uFDD0]|[!-~]\p{M}+[!-~]/u;

const NO_BREAK_SPACES: ReadonlySet<string> = new Set(['\u00A0', '\u2007', '\u202F']);
/** A run with no mark and no no-break space in it: the view drops all of it. */
const ONLY_HIDDEN = /^[\p{Cf}\p{DI}\uFDD0]+$/u;

/** Printable, non-space ASCII: `!` (0x21) to `~` (0x7E). */
function isPrintableAscii(code: number): boolean {
  return code >= 0x21 && code <= 0x7e;
}

/** `\w` under the patterns' `iu` flags, which is what their `\b` tests. */
const WORD_CHARACTER = /^\w$/iu;

/**
 * A word character to `\b`, as the engine itself answers it under `iu`:
 * `[A-Za-z0-9_]`, plus U+017F and U+212A, which fold into it (Sol F2).
 */
function isWordCharacter(code: number): boolean {
  return code >= 0 && WORD_CHARACTER.test(String.fromCodePoint(code));
}

/** False for the overwhelmingly common text that contains nothing the view would drop. */
export function needsDetectionView(value: string): boolean {
  return NEEDS_VIEW.test(value);
}

export interface DetectionView {
  /** The text with hidden characters removed and no-break spaces made plain. */
  readonly text: string;
  /** For each code unit of `text`, where in the original the code units it stands for start. */
  readonly origin: Int32Array;
  /** ...and where they end: one past `origin`, or past a whole hidden gap for a marker. */
  readonly end: Int32Array;
}

/**
 * Build the view of `value` and its index map. Linear: one regex walk over the
 * text, and one pass over each hidden run.
 */
export function buildDetectionView(value: string): DetectionView {
  const pieces: string[] = [];
  const origin = new Int32Array(value.length);
  const end = new Int32Array(value.length);
  let length = 0;
  // The last character the view emitted, for the combining-mark rule and the
  // boundary marker.
  let previous = -1;
  // Where the characters dropped since that emission start, or -1.
  let gapStart = -1;

  const unit = (from: number, to: number): void => {
    origin[length] = from;
    end[length] = to;
    length += 1;
  };
  // The view emits `code` next: if hidden characters it dropped sat between
  // two word characters, they were a word break, and the marker keeps one.
  const closeGap = (at: number, code: number): void => {
    if (gapStart >= 0 && isWordCharacter(previous) && isWordCharacter(code)) {
      pieces.push(BOUNDARY_MARKER);
      unit(gapStart, at);
    }
    gapStart = -1;
  };
  const copy = (from: number, to: number): void => {
    if (to <= from) return;
    closeGap(from, value.charCodeAt(from));
    pieces.push(value.slice(from, to));
    for (let index = from; index < to; index += 1) unit(index, index + 1);
    previous = value.charCodeAt(to - 1);
  };
  const drop = (from: number): void => {
    if (gapStart < 0) gapStart = from;
  };

  let cursor = 0;
  HIDDEN_RUN.lastIndex = 0;
  for (let run = HIDDEN_RUN.exec(value); run !== null; run = HIDDEN_RUN.exec(value)) {
    copy(cursor, run.index);
    const runEnd = run.index + run[0].length;
    cursor = runEnd;
    if (ONLY_HIDDEN.test(run[0])) {
      drop(run.index);
      continue;
    }
    // A no-break space inside the run becomes a visible space, so a mark before
    // it is not between two printable characters.
    let lastSpaceInRun = -1;
    for (const space of NO_BREAK_SPACES) {
      const at = run[0].lastIndexOf(space);
      if (at >= 0) lastSpaceInRun = Math.max(lastSpaceInRun, run.index + at);
    }
    const nextAfterRun = runEnd < value.length ? value.charCodeAt(runEnd) : -1;
    // Marks between two printable characters and nothing visible among them:
    // the whole run goes, with no need to look at it character by character.
    if (lastSpaceInRun < 0 && isPrintableAscii(previous) && isPrintableAscii(nextAfterRun)) {
      drop(run.index);
      continue;
    }
    for (let index = run.index; index < runEnd; ) {
      const character = String.fromCodePoint(value.codePointAt(index) ?? 0);
      if (NO_BREAK_SPACES.has(character)) {
        closeGap(index, 0x20);
        pieces.push(' ');
        unit(index, index + 1);
        previous = 0x20;
      } else if (
        // Anything else in a run is a combining mark, hidden only between two
        // printable ASCII characters.
        !ALWAYS_HIDDEN.test(character) &&
        !(isPrintableAscii(previous) && index > lastSpaceInRun && isPrintableAscii(nextAfterRun))
      ) {
        // A mark the view keeps, such as the accent on a word it belongs to.
        closeGap(index, character.codePointAt(0) ?? -1);
        pieces.push(character);
        for (let offset = 0; offset < character.length; offset += 1) {
          unit(index + offset, index + offset + 1);
        }
        previous = character.codePointAt(0) ?? -1;
      } else {
        drop(index);
      }
      index += character.length;
    }
  }
  copy(cursor, value.length);
  return {
    text: pieces.join(''),
    origin: origin.subarray(0, length),
    end: end.subarray(0, length),
  };
}

/** The view text as a reader reads it, for a shape test that counts characters. */
export function withoutMarkers(text: string): string {
  return text.replaceAll(BOUNDARY_MARKER, '');
}

/**
 * The same pattern, over a view that holds boundary markers: every atom may be
 * followed by any number of markers, so a class or a literal joins across one
 * exactly as it would across nothing, while `\b` still sees the marker as a
 * break. Text with no marker in it matches exactly as the original pattern
 * does. Only that marker-star may consume a marker: each atom is first made to
 * exclude it (`excludingMarker`), and one that still matches it throws. Only
 * the constructs the pattern set uses are accepted, and anything else throws
 * when the module loads, not when a user types.
 */
export function markerTolerant(pattern: RegExp): RegExp {
  const { source, flags } = pattern;
  let out = '';
  for (let index = 0; index < source.length; ) {
    const character = source.charAt(index);
    let atom: string;
    if (character === '\\') {
      const escaped = source.slice(index, index + 2);
      index += 2;
      // `\b` is an assertion, not an atom: it is what the marker is for.
      if (escaped === '\\b') {
        out += escaped;
        continue;
      }
      if (escaped === '\\u' || escaped === '\\p' || escaped === '\\x' || escaped === '\\c') {
        throw new Error(`markerTolerant: unsupported escape in /${source}/`);
      }
      atom = escaped;
    } else if (character === '[') {
      let close = index + 1;
      if (source.charAt(close) === '^') close += 1;
      while (close < source.length && source.charAt(close) !== ']') {
        close += source.charAt(close) === '\\' ? 2 : 1;
      }
      if (close >= source.length) throw new Error(`markerTolerant: unclosed class in /${source}/`);
      atom = source.slice(index, close + 1);
      index = close + 1;
    } else if (character === '.') {
      atom = character;
      index += 1;
    } else if (character === '(') {
      if (source.startsWith('(?:', index)) {
        out += '(?:';
        index += 3;
      } else if (source.charAt(index + 1) === '?') {
        throw new Error(`markerTolerant: unsupported group in /${source}/`);
      } else {
        out += '(';
        index += 1;
      }
      continue;
    } else if (character === '{') {
      const close = source.indexOf('}', index);
      if (close < 0) throw new Error(`markerTolerant: unclosed quantifier in /${source}/`);
      out += source.slice(index, close + 1);
      index = close + 1;
      continue;
    } else if (')|?*+'.includes(character)) {
      out += character;
      index += 1;
      continue;
    } else if ('^$'.includes(character)) {
      throw new Error(`markerTolerant: unsupported token in /${source}/`);
    } else {
      atom = String.fromCodePoint(source.codePointAt(index) ?? 0);
      index += atom.length;
    }
    const derived = excludingMarker(atom, flags);
    // The module-load assertion: a derived atom that can match the marker
    // could take it from the marker-star, and one marker taken two ways is
    // what made an unclosed quote backtrack exponentially (Sol F1).
    if (asSingle(derived, flags).test(BOUNDARY_MARKER)) {
      throw new Error(`markerTolerant: an atom in /${source}/ can match the boundary marker`);
    }
    // A marker only ever sits between two word characters, so an atom that
    // cannot match one never has a marker after it.
    out += canMatchWordCharacter(derived, flags) ? `(?:${derived}${MARKER_RUN})` : derived;
  }
  return new RegExp(out, flags);
}

/**
 * The atom, made unable to match the marker: a negated class gains it, and `.`,
 * `\S`, `\W` and `\D` become the negated classes they stand for, plus it. Any
 * other atom is returned as it is, for the assertion in `markerTolerant`.
 */
function excludingMarker(atom: string, flags: string): string {
  if (atom.startsWith('[^')) return `${atom.slice(0, -1)}${MARKER_SOURCE}]`;
  if (atom === '.') {
    return flags.includes('s') ? `[^${MARKER_SOURCE}]` : `[^\\n\\r\\u2028\\u2029${MARKER_SOURCE}]`;
  }
  if (atom === '\\S' || atom === '\\W' || atom === '\\D') {
    return `[^\\${atom.charAt(1).toLowerCase()}${MARKER_SOURCE}]`;
  }
  return atom;
}

/** One atom as a whole-string pattern under the same flags, for testing single characters. */
function asSingle(atom: string, flags: string): RegExp {
  return new RegExp(`^(?:${atom})$`, flags.replace('g', ''));
}

/** Every character `\w` accepts under `iu`: ASCII word characters, long s and the Kelvin sign. */
const WORD_CHARACTERS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_\u017F\u212A';

function canMatchWordCharacter(atom: string, flags: string): boolean {
  const single = asSingle(atom, flags);
  for (const character of WORD_CHARACTERS) if (single.test(character)) return true;
  return false;
}

// ── Masking through the view ────────────────────────────────────────────────
//
// The patterns run in order, each over the text the previous one left, exactly
// as they do on plain text. Each view code unit therefore carries the ORIGINAL
// span it stands for: a plain character stands for itself (plus nothing), and
// every unit of a sentinel stands for the whole original span it replaced, so a
// later pattern that swallows an earlier sentinel swallows its span too.

// A unit's kind: 0 for a plain character, or which part of a sentinel it is.
const SENTINEL_START = 1;
const SENTINEL_REST = 2;

/** A half-open range of code units, `[start, end)`. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

export interface MaskableView {
  readonly text: string;
  /** Original start of each view code unit. */
  readonly from: Int32Array;
  /** Original end of each view code unit. */
  readonly to: Int32Array;
  /** 0 for a plain character, or which part of a sentinel this unit is. */
  readonly kind: Uint8Array;
}

export function maskableView(view: DetectionView): MaskableView {
  return {
    text: view.text,
    from: view.origin,
    to: view.end,
    kind: new Uint8Array(view.origin.length),
  };
}

/** Widen spans that cut into a sentinel to cover all of it, and merge any that then touch. */
function wholeSentinelSpans(view: MaskableView, spans: readonly Span[]): Span[] {
  const merged: Span[] = [];
  for (const span of spans) {
    let { start, end } = span;
    while (start > 0 && view.kind[start] === SENTINEL_REST) start -= 1;
    while (end < view.kind.length && view.kind[end] === SENTINEL_REST) end += 1;
    const last = merged.at(-1);
    if (last !== undefined && start < last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, end) };
    } else {
      merged.push({ start, end });
    }
  }
  return merged;
}

/**
 * Replace each span of the view with `sentinel`. `spans` are ordered and do not
 * overlap, as one global regex pass produces them.
 */
export function maskView(
  view: MaskableView,
  spans: readonly Span[],
  sentinel: string
): MaskableView {
  const whole = wholeSentinelSpans(view, spans);
  const capacity = view.text.length + whole.length * sentinel.length;
  const from = new Int32Array(capacity);
  const to = new Int32Array(capacity);
  const kind = new Uint8Array(capacity);
  const pieces: string[] = [];
  let length = 0;
  let cursor = 0;

  const copy = (start: number, end: number): void => {
    if (end <= start) return;
    pieces.push(view.text.slice(start, end));
    from.set(view.from.subarray(start, end), length);
    to.set(view.to.subarray(start, end), length);
    kind.set(view.kind.subarray(start, end), length);
    length += end - start;
  };

  for (const span of whole) {
    copy(cursor, span.start);
    const spanFrom = view.from[span.start] ?? 0;
    const spanTo = view.to[span.end - 1] ?? spanFrom;
    pieces.push(sentinel);
    for (let unit = 0; unit < sentinel.length; unit += 1) {
      from[length] = spanFrom;
      to[length] = spanTo;
      kind[length] = unit === 0 ? SENTINEL_START : SENTINEL_REST;
      length += 1;
    }
    cursor = span.end;
  }
  copy(cursor, view.text.length);
  return {
    text: pieces.join(''),
    from: from.subarray(0, length),
    to: to.subarray(0, length),
    kind: kind.subarray(0, length),
  };
}

/**
 * The original text with every masked span replaced by `sentinel`. Everything
 * outside a mask, hidden characters and no-break spaces included, comes from
 * the original as it was.
 */
export function renderMasked(original: string, view: MaskableView, sentinel: string): string {
  let out = '';
  let cursor = 0;
  for (let index = 0; index < view.kind.length; index += 1) {
    if (view.kind[index] !== SENTINEL_START) continue;
    out += original.slice(cursor, view.from[index]) + sentinel;
    cursor = view.to[index] ?? cursor;
  }
  return out + original.slice(cursor);
}
