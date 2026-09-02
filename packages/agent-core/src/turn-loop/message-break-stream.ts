// The live half of the message-break protocol (F2; see
// `@worksmith/protocol`'s `message-break.ts` for the vocabulary and the
// collected half): a chunk-level transform that turns `<next-message>` lines in
// a step's streamed text into REAL message boundaries, mid-stream.
//
// It sits directly after `normalizeRunLifecycleChunk` on the durable/public
// side of the step runner — the SDK collector still receives the raw stream, so
// checkpoints and resume seeds keep the model's literal text and none of the
// resume machinery learns anything new. At a break it emits the same synthetic
// opening D-63's approval resume proved out (`text-end` → `finish-step` →
// `start` → `start-step` → `text-start`), under a continuation id both this
// side and the collected splitter derive without talking to each other.
//
// STREAMING DISCIPLINE. Words are forwarded eagerly; what is held back is
// exactly what the collected splitter's seam trimming may later drop — every
// undecided whitespace run, and a line that is still a prefix of the break
// token. A character that rules the break out flushes the held bytes verbatim;
// a newline that confirms it drops them with the seam. Holding ALL undecided
// whitespace (not only newlines) is what makes each streamed message's text
// byte-identical to the collected side's seam-trimmed segments — trailing
// spaces before a break line, CR of a CRLF pair, and blank runs all resolve
// the same way on both sides.
//
// WHAT NEVER SPLITS, matching the collected side rule for rule: break lines
// inside a fenced code block (an unclosed fence holds the rest of the part);
// an indented break line (four spaces is code); a break with no words before
// it in its own part (never an empty message — the head break is swallowed and
// the message keeps its id); a break at a part's tail (nothing follows it, and
// whatever parts come later stay in the open message); anything past
// `MESSAGE_BREAK_MAX_MESSAGES` (later breaks become paragraph breaks); and a
// break while another part is still open, where a synthetic `start` would
// violate the chunk-sequence schema.

import {
  isMessageBreakLine,
  isMessageBreakLinePrefix,
  MESSAGE_BREAK_MAX_MESSAGES,
  messageBreakContinuationId,
  nextFenceState,
} from '@worksmith/protocol';
import type { UIMessageChunk } from 'ai';

import { vendorChunkFromMirror } from './vendor-chunk.js';

type TextStartChunk = Extract<UIMessageChunk, { readonly type: 'text-start' }>;
type TextDeltaChunk = Extract<UIMessageChunk, { readonly type: 'text-delta' }>;

/** What a decided-but-not-yet-opened seam is waiting to become. */
type PendingSeam = 'boundary' | 'join';

interface OpenTextPart {
  readonly id: string;
  /** The part's own `text-start`, replayed verbatim to reopen it after a cut. */
  readonly start: TextStartChunk;
  /** Line-based fence state, reset per part like the collected splitter's. */
  fence: string | null;
  /** The current line as the model wrote it, held bytes included. */
  line: string;
  /** The undecided whitespace run, held until content or a seam claims it. */
  heldWs: string;
  /** A line body still viable as the break token, held until decided. */
  heldLine: string;
  atLineStart: boolean;
  /** Whether this PART has emitted any non-whitespace yet (head-break rule). */
  emittedInPart: boolean;
  /** We emitted this part's `text-end` at a cut; swallow the SDK's own. */
  closedEarly: boolean;
  /** A decided seam waiting for its first non-whitespace character. */
  pendingSeam: PendingSeam | null;
  /** Dropping the seam's leading whitespace after a swallowed or folded break. */
  droppingWs: boolean;
}

const isWs = (char: string): boolean => /\s/u.test(char);

/** Keep per-line bookkeeping cheap on pathological single-line streams. */
const LINE_TRACK_LIMIT = 512;

function trackLine(line: string, char: string): string {
  return line.length >= LINE_TRACK_LIMIT ? line : line + char;
}

/**
 * A stateful per-dispatch transform over the normalized durable/public chunk
 * stream. Returns, for each chunk, the chunks the stream actually carries —
 * usually `[chunk]`, sometimes a rewritten delta, sometimes a whole boundary.
 */
export function createMessageBreakChunkTransform(): (
  chunk: UIMessageChunk
) => readonly UIMessageChunk[] {
  /** The current source message's id as the stream last named it. */
  let baseMessageId: string | null = null;
  /** Next continuation ordinal for {@link messageBreakContinuationId}. */
  let ordinal = 2;
  /** Messages the current source message has become, against the cap. */
  let messagesOpened = 1;
  /** Reasoning/tool parts still open — a cut under one would be an invalid stream. */
  const openOtherParts = new Set<string>();
  let part: OpenTextPart | null = null;

  function flushDelta(emitted: UIMessageChunk[], template: TextDeltaChunk | null, text: string) {
    if (text.length === 0 || part === null) return;
    emitted.push(
      template !== null
        ? { ...template, delta: text }
        : (vendorChunkFromMirror({
            type: 'text-delta',
            id: part.id,
            delta: text,
          }) as UIMessageChunk)
    );
  }

  /**
   * A confirmed break line: decide what the seam becomes. Held bytes belong to
   * the seam and are dropped in every branch. The boundary itself is NOT
   * opened here — it opens lazily at the next real flush, so a break followed
   * by nothing (or only by more breaks) never opens an empty message. Returns
   * the (possibly flushed) running emission buffer.
   */
  function decideCut(emitted: UIMessageChunk[], template: TextDeltaChunk | null, out: string) {
    const open = part as OpenTextPart;
    open.heldWs = '';
    open.heldLine = '';
    // A break while a seam is already pending is a doubled break: the empty
    // piece between them sends nothing, exactly as the collected splitter
    // drops an emptied segment.
    if (open.pendingSeam !== null || open.droppingWs) return out;
    if (!open.emittedInPart) {
      // A break before any words in this part opens nothing — the message
      // under way keeps its id, and the seam's whitespace goes with the break.
      open.droppingWs = true;
      return out;
    }
    if (
      baseMessageId === null ||
      messagesOpened >= MESSAGE_BREAK_MAX_MESSAGES ||
      openOtherParts.size > 0
    ) {
      open.pendingSeam = 'join';
      return out;
    }
    flushDelta(emitted, template, out);
    emitted.push(vendorChunkFromMirror({ type: 'text-end', id: open.id }) as UIMessageChunk);
    open.closedEarly = true;
    open.pendingSeam = 'boundary';
    return '';
  }

  /**
   * Real text is about to flush: if a seam is pending, realize it first — a
   * boundary opens the next message around the flush, a fold becomes the
   * paragraph break the collected splitter joins with. Returns the emission
   * buffer the flush should continue with.
   */
  function commitSeam(emitted: UIMessageChunk[], template: TextDeltaChunk | null, out: string) {
    const open = part as OpenTextPart;
    if (open.pendingSeam === null) return out;
    if (open.pendingSeam === 'join') {
      open.pendingSeam = null;
      return `${out}\n\n`;
    }
    open.pendingSeam = null;
    flushDelta(emitted, template, out);
    messagesOpened += 1;
    const messageId = messageBreakContinuationId(baseMessageId as string, ordinal);
    ordinal += 1;
    emitted.push(
      vendorChunkFromMirror({ type: 'finish-step' }) as UIMessageChunk,
      vendorChunkFromMirror({ type: 'start', messageId }) as UIMessageChunk,
      vendorChunkFromMirror({ type: 'start-step' }) as UIMessageChunk,
      { ...open.start }
    );
    open.closedEarly = false;
    open.emittedInPart = false;
    return '';
  }

  function processDelta(chunk: TextDeltaChunk): readonly UIMessageChunk[] {
    const open = part as OpenTextPart;
    const emitted: UIMessageChunk[] = [];
    let out = '';
    for (const char of chunk.delta) {
      if (open.fence !== null) {
        // Fenced content is literal, break lines included. Only the closing
        // line can change anything — and the newline that terminates THAT line
        // is already outside the fence: a break directly after a code block
        // owns it as seam whitespace, so it is held rather than emitted, or
        // the streamed text would keep a trailing byte the collected splitter
        // trims.
        if (char === '\n') {
          const next = nextFenceState(open.fence, open.line);
          open.line = '';
          open.atLineStart = true;
          if (next === null) {
            open.fence = null;
            // heldWs is empty inside a fence (everything emits eagerly), so
            // the closing newline starts the possible seam run.
            open.heldWs += '\n';
            continue;
          }
          out += char;
          continue;
        }
        out += char;
        open.line = trackLine(open.line, char);
        continue;
      }
      if ((open.pendingSeam !== null || open.droppingWs) && open.heldLine === '') {
        // The seam owns the whitespace on both of its sides: withhold it from
        // the OUTPUT until the next word claims the seam (the collected
        // splitter's trim) — but keep it in `line`, because classification
        // reads original lines on both sides. Dropping a line's indentation
        // before classifying it turned `    <next-message>` into a break and
        // `    ```` into a fence, making the stream disagree with the
        // collected splitter about how many messages the text was. Once a
        // candidate line has started, its own path takes over — the seam
        // itself stays pending until a flush commits it.
        if (isWs(char)) {
          if (char === '\n') open.line = '';
          else open.line = trackLine(open.line, char);
          continue;
        }
        open.droppingWs = false;
        open.atLineStart = true;
      }
      if (char !== '\n') open.line = trackLine(open.line, char);
      if (open.heldLine !== '') {
        if (char === '\n') {
          if (isMessageBreakLine(open.line)) {
            out = decideCut(emitted, chunk, out);
          } else {
            out = commitSeam(emitted, chunk, out);
            out += `${open.heldWs}${open.heldLine}\n`;
            open.emittedInPart = true;
            open.fence = nextFenceState(open.fence, open.line);
            open.heldWs = '';
            open.heldLine = '';
          }
          open.line = '';
          open.atLineStart = true;
          continue;
        }
        open.heldLine += char;
        if (!isMessageBreakLinePrefix(open.line)) {
          out = commitSeam(emitted, chunk, out);
          out += open.heldWs + open.heldLine;
          open.emittedInPart = true;
          open.heldWs = '';
          open.heldLine = '';
          open.atLineStart = false;
        }
        continue;
      }
      if (char === '\n') {
        const fence = nextFenceState(open.fence, open.line);
        open.line = '';
        open.atLineStart = true;
        if (fence !== null) {
          // The line just completed opened a fence: nothing inside it can be a
          // seam, so the newline is content rather than a held run.
          open.fence = fence;
          out += `${open.heldWs}\n`;
          open.heldWs = '';
          continue;
        }
        open.heldWs += '\n';
        continue;
      }
      if (isWs(char)) {
        // Any whitespace is undecided until the next word or seam claims it —
        // trailing spaces before a break line (and the CR of a CRLF) belong to
        // the seam, so they may not be emitted yet.
        open.heldWs += char;
        continue;
      }
      if (open.atLineStart && isMessageBreakLinePrefix(open.line)) {
        open.heldLine = char;
        continue;
      }
      out = commitSeam(emitted, chunk, out);
      out += open.heldWs + char;
      open.heldWs = '';
      open.atLineStart = false;
      open.emittedInPart = true;
    }
    flushDelta(emitted, chunk, out);
    return emitted;
  }

  /** Part is ending: settle held bytes — a trailing break sends nothing. */
  function resolvePartEnd(emitted: UIMessageChunk[]) {
    const open = part as OpenTextPart;
    if (open.heldLine !== '' && open.fence === null && isMessageBreakLine(open.line)) {
      return;
    }
    const held = open.heldWs + open.heldLine;
    if (held.length === 0) return;
    const out = commitSeam(emitted, null, '');
    flushDelta(emitted, null, out + held);
  }

  return (chunk: UIMessageChunk): readonly UIMessageChunk[] => {
    switch (chunk.type) {
      case 'start':
        baseMessageId =
          typeof chunk.messageId === 'string' && chunk.messageId.length > 0
            ? chunk.messageId
            : null;
        ordinal = 2;
        messagesOpened = 1;
        part = null;
        return [chunk];
      case 'text-start':
        part = {
          id: chunk.id,
          start: chunk,
          fence: null,
          line: '',
          heldWs: '',
          heldLine: '',
          atLineStart: true,
          emittedInPart: false,
          closedEarly: false,
          pendingSeam: null,
          droppingWs: false,
        };
        return [chunk];
      case 'text-delta': {
        if (part === null || chunk.id !== part.id) return [chunk];
        return processDelta(chunk);
      }
      case 'text-end': {
        if (part === null || chunk.id !== part.id) return [chunk];
        const emitted: UIMessageChunk[] = [];
        resolvePartEnd(emitted);
        const closedEarly = part.closedEarly;
        part = null;
        if (!closedEarly) emitted.push(chunk);
        return emitted;
      }
      case 'reasoning-start':
        openOtherParts.add(`reasoning:${chunk.id}`);
        return [chunk];
      case 'reasoning-end':
        openOtherParts.delete(`reasoning:${chunk.id}`);
        return [chunk];
      case 'tool-input-start':
        openOtherParts.add(`tool:${chunk.toolCallId}`);
        return [chunk];
      case 'tool-input-error':
      case 'tool-output-available':
      case 'tool-output-error':
      case 'tool-output-denied':
        openOtherParts.delete(`tool:${chunk.toolCallId}`);
        return [chunk];
      default: {
        // Defensive: a terminal or step chunk arriving while a text part is
        // still open (an aborted stream) must not strand held bytes.
        if (
          part !== null &&
          (chunk.type === 'finish' ||
            chunk.type === 'finish-step' ||
            chunk.type === 'error' ||
            chunk.type === 'abort')
        ) {
          const emitted: UIMessageChunk[] = [];
          resolvePartEnd(emitted);
          part = null;
          emitted.push(chunk);
          return emitted;
        }
        return [chunk];
      }
    }
  };
}
