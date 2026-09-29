// The message-break protocol (F2): how one model step says "…and that was a
// whole message — the next thing I write is another one."
//
// WHY IT EXISTS. D-63 made one message per MODEL STEP, so a turn that calls
// tools texts like a person — but a turn that never calls a tool is one step,
// and "send me three messages" arrived as one bubble with three lines in it.
// The D-64 voice section promises "your text between tool calls arrives as
// separate messages", which a text-only turn structurally cannot honour: there
// is nothing between tool calls. This module is the missing boundary: an
// explicit token the model writes on its own line, split on by the runtime so
// each piece becomes a REAL message — its own id, its own stream lifecycle, its
// own durable transcript row — not a render-time bubble.
//
// WHY A TOKEN AND NOT BLANK LINES. Blank lines are ordinary Markdown: splitting
// on them would shred every two-paragraph answer into two messages nobody asked
// for (render-time bubbling already handles that look). The boundary has to be
// something the model only writes when it MEANS "send", which is why it is
// taught in the messaging-voice prompt section right beside the delivery facts.
//
// WHERE IT IS ENFORCED — two seams that must cut in the same place, the same
// discipline D-63's approval-resume split established:
//   - the live chunk stream (`agent-core/turn-loop/message-break-stream.ts`)
//     closes the open message and opens the next one mid-stream;
//   - the collected `UIMessage`s (`splitPartsAtMessageBreaks` here, applied by
//     turn finalization and by the desktop settlement writer) split the same
//     text at the same offsets with the same derived ids.
// Both sides derive continuation ids with {@link messageBreakContinuationId},
// so live rendering, the durable stream ledger, the transcript rows and the
// settled snapshot agree message for message without talking to each other.

/** The token an agent puts alone on a line to end one message and start the next. */
export const MESSAGE_BREAK_TOKEN = '<next-message>';

/**
 * The most messages one model step's text may become. Past the cap remaining
 * break tokens degrade into paragraph breaks inside the final message: a cap
 * that silently dropped text would be worse than a long last bubble, and a
 * model that writes nine breaks is not texting any more.
 */
export const MESSAGE_BREAK_MAX_MESSAGES = 8;

/**
 * A break line: the token alone on its line. Up to three leading spaces (four
 * is an indented code block, whose content must never split), tolerant of a
 * self-closing spelling, the closing spelling `</next-message>` (models
 * sometimes "close" each piece as well as opening the next; a doubled break
 * sends nothing extra) and trailing blanks, and nothing else — a line that
 * QUOTES the token inside backticks or a sentence stays text.
 */
const MESSAGE_BREAK_LINE = /^ {0,3}<\/?next-message[ \t]*\/?>[ \t]*\r?$/;

/** How a break line's token starts, in the opening and the closing spelling. */
const BREAK_TOKEN_HEADS = ['<next-message', '</next-message'] as const;

/** Whether a complete line (no trailing `\n`) is a message break. */
export function isMessageBreakLine(line: string): boolean {
  return MESSAGE_BREAK_LINE.test(line);
}

/**
 * Whether `line`, still incomplete, could yet become a break line — the
 * streaming side holds such a line back until its newline decides it, and
 * flushes the moment a character rules it out.
 */
export function isMessageBreakLinePrefix(line: string): boolean {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === ' ') index += 1;
  const rest = line.slice(index);
  return BREAK_TOKEN_HEADS.some((head) => {
    if (rest.length <= head.length) return head.startsWith(rest);
    if (!rest.startsWith(head)) return false;
    return /^[ \t]*\/?(?:>[ \t]*\r?)?$/.test(rest.slice(head.length));
  });
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Whether `line` closes the fence opened by `marker` (same char, no shorter). */
function closesFence(line: string, marker: string): boolean {
  const trimmed = line.trim();
  const char = marker[0];
  if (char === undefined || !trimmed.startsWith(char)) return false;
  let run = 0;
  while (run < trimmed.length && trimmed[run] === char) run += 1;
  return run >= marker.length && trimmed.slice(run).trim() === '';
}

/**
 * Advance line-based fence state by one complete line. Exported for the
 * streaming splitter, so the two sides cannot disagree about what a fence is.
 */
export function nextFenceState(openFence: string | null, line: string): string | null {
  if (openFence !== null) {
    return closesFence(line, openFence) ? null : openFence;
  }
  return FENCE_OPEN.exec(line)?.[1] ?? null;
}

/**
 * One text's segments at its break lines, or `null` when no break line touched
 * it (the caller keeps the original untouched — most text, most of the time).
 *
 * The rules, each shared with the streaming side:
 *  - a break line inside a fenced code block is content, never a boundary, and
 *    an unclosed fence holds everything after it together;
 *  - the whitespace run touching a break — trailing blanks before it, leading
 *    blanks after — belongs to the seam and is dropped with it, so a segment
 *    never opens or closes with the blank lines that framed the token;
 *  - a segment emptied by that trimming is dropped (a break at the very start,
 *    the very end, or doubled up sends nothing);
 *  - past `allowance` segments the remaining breaks collapse into paragraph
 *    breaks inside the final segment.
 *
 * The text's own outer whitespace is untouched: only seam edges are trimmed,
 * so a split reassembles byte-identically with what the stream side emitted.
 */
export function splitTextAtMessageBreaks(
  text: string,
  allowance: number = MESSAGE_BREAK_MAX_MESSAGES
): readonly string[] | null {
  if (!BREAK_TOKEN_HEADS.some((head) => text.includes(head))) return null;
  const lines = text.split('\n');
  let fence: string | null = null;
  const breakLines = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (fence === null && isMessageBreakLine(line)) {
      breakLines.add(index);
      continue;
    }
    fence = nextFenceState(fence, line);
  }
  if (breakLines.size === 0) return null;
  const rawSegments: string[] = [];
  let start = 0;
  for (let index = 0; index <= lines.length; index += 1) {
    if (index < lines.length && !breakLines.has(index)) continue;
    rawSegments.push(lines.slice(start, index).join('\n'));
    start = index + 1;
  }
  const lastRaw = rawSegments.length - 1;
  const segments = rawSegments
    .map((segment, index) => {
      const left = index > 0 ? segment.replace(/^\s+/u, '') : segment;
      return index < lastRaw ? left.replace(/\s+$/u, '') : left;
    })
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return [];
  const cap = Math.max(1, allowance);
  if (segments.length <= cap) return segments;
  return [...segments.slice(0, cap - 1), segments.slice(cap - 1).join('\n\n')];
}

/** The structural face of a text part, loose enough for snapshot-shaped parts. */
interface TextLikePart {
  readonly type?: unknown;
  readonly text?: unknown;
}

function isTextPart(part: unknown): part is TextLikePart & { readonly text: string } {
  return (
    part !== null &&
    typeof part === 'object' &&
    (part as TextLikePart).type === 'text' &&
    typeof (part as TextLikePart).text === 'string'
  );
}

/**
 * One message's parts regrouped at its break lines: each group is one message's
 * parts, in order, and only text parts are ever divided. Returns `null` when no
 * break touched anything, so callers can keep the original objects (and the
 * renderer's memoization) intact.
 *
 * The grouping rules mirror the streaming side exactly:
 *  - a break with no preceding words IN ITS OWN PART is dropped where it
 *    stands — it never opens an empty message, and never splits around a part
 *    boundary the model did not write words across;
 *  - a break at the tail of a part sends nothing, and whatever parts follow
 *    (a tool call, more text) stay with the message that was already open;
 *  - a text part whose entire content was breaks and blanks keeps an empty
 *    text part, byte-matching the stream's opened-then-closed empty part;
 *  - `cap` bounds the total messages one source message may become.
 *
 * Non-text parts ride with whichever message is open when they occur, which is
 * the same place the stream leaves them.
 */
export function splitPartsAtMessageBreaks<P>(
  parts: readonly P[],
  cap: number = MESSAGE_BREAK_MAX_MESSAGES
): readonly (readonly P[])[] | null {
  const groups: P[][] = [[]];
  let changed = false;
  for (const part of parts) {
    const current = groups[groups.length - 1] as P[];
    if (!isTextPart(part)) {
      current.push(part);
      continue;
    }
    const allowance = Math.max(1, cap - groups.length + 1);
    const segments = splitTextAtMessageBreaks(part.text, allowance);
    if (segments === null) {
      current.push(part);
      continue;
    }
    changed = true;
    if (segments.length === 0) {
      current.push({ ...part, text: '' } as P);
      continue;
    }
    segments.forEach((segment, index) => {
      if (index > 0) groups.push([]);
      (groups[groups.length - 1] as P[]).push({ ...part, text: segment } as P);
    });
  }
  return changed ? groups : null;
}

/**
 * The id of the `ordinal`-th message split out of the message `baseId` named
 * (ordinal 2 is the first continuation). Derived, never generated, for the same
 * reason `assistant-message-id.ts` derives: a crash-resume or a settlement
 * replay must mint the id the live stream already used, and both sides can
 * compute this without passing it. Suffix characters stay inside
 * `runtimeIdSchema`'s alphabet, so the id rides the public `start` chunk.
 */
export function messageBreakContinuationId(baseId: string, ordinal: number): string {
  return `${baseId}-m${ordinal}`;
}
