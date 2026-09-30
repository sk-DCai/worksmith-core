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
// Most text contains none of these, so `needsDetectionView` is one linear scan
// and the view is built only when it would differ from the text.

/** Always invisible: format characters and the default-ignorable code points. */
const ALWAYS_HIDDEN = /^[\p{Cf}\p{DI}]$/u;
/** One maximal run of characters the view may remove or rewrite. */
const HIDDEN_RUN = /[\p{Cf}\p{DI}\p{M}\u00A0\u2007\u202F]+/gu;
/** Could the view differ from the text at all? A mark only matters after ASCII. */
const NEEDS_VIEW = /[\p{Cf}\p{DI}\u00A0\u2007\u202F]|[!-~]\p{M}/u;

const NO_BREAK_SPACES: ReadonlySet<string> = new Set(['\u00A0', '\u2007', '\u202F']);
/** A run with no mark and no no-break space in it: the view drops all of it. */
const ONLY_HIDDEN = /^[\p{Cf}\p{DI}]+$/u;

/** Printable, non-space ASCII: `!` (0x21) to `~` (0x7E). */
function isPrintableAscii(code: number): boolean {
  return code >= 0x21 && code <= 0x7e;
}

/** False for the overwhelmingly common text that contains nothing the view would change. */
export function needsDetectionView(value: string): boolean {
  return NEEDS_VIEW.test(value);
}

export interface DetectionView {
  /** The text with hidden characters removed and no-break spaces made plain. */
  readonly text: string;
  /** For each code unit of `text`, the index of the code unit of the original it came from. */
  readonly origin: Int32Array;
}

/**
 * Build the view of `value` and its index map. Linear: one regex walk over the
 * text, and one pass over each hidden run.
 */
export function buildDetectionView(value: string): DetectionView {
  const pieces: string[] = [];
  const origin = new Int32Array(value.length);
  let length = 0;
  // The last character the view emitted, for the combining-mark rule.
  let previous = -1;

  const copy = (from: number, to: number): void => {
    if (to <= from) return;
    pieces.push(value.slice(from, to));
    for (let index = from; index < to; index += 1) origin[length++] = index;
    previous = value.charCodeAt(to - 1);
  };

  let cursor = 0;
  HIDDEN_RUN.lastIndex = 0;
  for (let run = HIDDEN_RUN.exec(value); run !== null; run = HIDDEN_RUN.exec(value)) {
    copy(cursor, run.index);
    const end = run.index + run[0].length;
    cursor = end;
    if (ONLY_HIDDEN.test(run[0])) continue;
    // A no-break space inside the run becomes a visible space, so a mark before
    // it is not between two printable characters.
    let lastSpaceInRun = -1;
    for (const space of NO_BREAK_SPACES) {
      const at = run[0].lastIndexOf(space);
      if (at >= 0) lastSpaceInRun = Math.max(lastSpaceInRun, run.index + at);
    }
    const nextAfterRun = end < value.length ? value.charCodeAt(end) : -1;
    // Marks between two printable characters and nothing visible among them:
    // the whole run goes, with no need to look at it character by character.
    if (lastSpaceInRun < 0 && isPrintableAscii(previous) && isPrintableAscii(nextAfterRun)) {
      continue;
    }
    for (let index = run.index; index < end; ) {
      const character = String.fromCodePoint(value.codePointAt(index) ?? 0);
      if (NO_BREAK_SPACES.has(character)) {
        pieces.push(' ');
        origin[length++] = index;
        previous = 0x20;
      } else if (
        // Anything else in a run is a combining mark, hidden only between two
        // printable ASCII characters.
        !ALWAYS_HIDDEN.test(character) &&
        !(isPrintableAscii(previous) && index > lastSpaceInRun && isPrintableAscii(nextAfterRun))
      ) {
        // A mark the view keeps, such as the accent on a word it belongs to.
        pieces.push(character);
        for (let unit = 0; unit < character.length; unit += 1) origin[length++] = index + unit;
        previous = character.codePointAt(0) ?? -1;
      }
      index += character.length;
    }
  }
  copy(cursor, value.length);
  return { text: pieces.join(''), origin: origin.subarray(0, length) };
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
  const to = new Int32Array(view.origin.length);
  for (let index = 0; index < to.length; index += 1) to[index] = (view.origin[index] ?? 0) + 1;
  return {
    text: view.text,
    from: view.origin,
    to,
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
