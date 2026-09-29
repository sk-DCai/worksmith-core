import { describe, expect, it } from 'vitest';
import { runtimeIdSchema } from '../src/runtime/limits.js';
import {
  isMessageBreakLine,
  isMessageBreakLinePrefix,
  MESSAGE_BREAK_MAX_MESSAGES,
  MESSAGE_BREAK_TOKEN,
  messageBreakContinuationId,
  splitPartsAtMessageBreaks,
  splitTextAtMessageBreaks,
} from '../src/runtime/message-break.js';

const BREAK = MESSAGE_BREAK_TOKEN;
/** The closing spelling models sometimes add after a piece; it is a break too. */
const CLOSE = '</next-message>';

describe('isMessageBreakLine', () => {
  it('accepts the token alone on its line, with tolerated dressing', () => {
    expect(isMessageBreakLine('<next-message>')).toBe(true);
    expect(isMessageBreakLine('  <next-message>')).toBe(true);
    expect(isMessageBreakLine('<next-message />')).toBe(true);
    expect(isMessageBreakLine('<next-message/>')).toBe(true);
    expect(isMessageBreakLine('<next-message>  ')).toBe(true);
    expect(isMessageBreakLine('<next-message>\r')).toBe(true);
  });

  it('accepts the closing spelling as the same break line', () => {
    expect(isMessageBreakLine('</next-message>')).toBe(true);
    expect(isMessageBreakLine('   </next-message>')).toBe(true);
    expect(isMessageBreakLine('</next-message>  ')).toBe(true);
    expect(isMessageBreakLine('</next-message>\r')).toBe(true);
    expect(isMessageBreakLine('    </next-message>')).toBe(false);
    expect(isMessageBreakLine('`</next-message>`')).toBe(false);
    expect(isMessageBreakLine('end it with </next-message> here')).toBe(false);
  });

  it('rejects anything that is not the token alone', () => {
    // Four leading spaces is indented code.
    expect(isMessageBreakLine('    <next-message>')).toBe(false);
    expect(isMessageBreakLine('`<next-message>`')).toBe(false);
    expect(isMessageBreakLine('use <next-message> to split')).toBe(false);
    expect(isMessageBreakLine('<next-message> ok')).toBe(false);
    expect(isMessageBreakLine('<NEXT-MESSAGE>')).toBe(false);
    expect(isMessageBreakLine('')).toBe(false);
  });
});

describe('isMessageBreakLinePrefix', () => {
  it('tracks every prefix of an accepted line and nothing else', () => {
    const line = '  <next-message />';
    for (let end = 0; end <= line.length; end += 1) {
      expect(isMessageBreakLinePrefix(line.slice(0, end))).toBe(true);
    }
    expect(isMessageBreakLinePrefix('<next-massage')).toBe(false);
    expect(isMessageBreakLinePrefix('    ')).toBe(false);
    expect(isMessageBreakLinePrefix('x')).toBe(false);
    expect(isMessageBreakLinePrefix('<next-message> x')).toBe(false);
  });

  it('tracks every prefix of the closing spelling, and lets other tags go', () => {
    const line = '   </next-message>';
    for (let end = 0; end <= line.length; end += 1) {
      expect(isMessageBreakLinePrefix(line.slice(0, end))).toBe(true);
    }
    expect(isMessageBreakLinePrefix('</d')).toBe(false);
    expect(isMessageBreakLinePrefix('</div>')).toBe(false);
    expect(isMessageBreakLinePrefix('<3')).toBe(false);
    expect(isMessageBreakLinePrefix('</next-message> x')).toBe(false);
  });
});

describe('splitTextAtMessageBreaks', () => {
  it('returns null for text no break touches, including quoted tokens', () => {
    expect(splitTextAtMessageBreaks('two\n\nparagraphs')).toBeNull();
    expect(splitTextAtMessageBreaks('inline `<next-message>` mention')).toBeNull();
    expect(splitTextAtMessageBreaks(`use ${BREAK} mid-sentence`)).toBeNull();
  });

  it('splits a multi-message turn into its pieces, seams trimmed', () => {
    expect(
      splitTextAtMessageBreaks(
        `Message one 👋\n${BREAK}\nMessage two ✨\n${BREAK}\nMessage three 🌿`
      )
    ).toEqual(['Message one 👋', 'Message two ✨', 'Message three 🌿']);
  });

  it('drops the blank run framing each break, and only that', () => {
    expect(splitTextAtMessageBreaks(`  lead\nA  \n\n ${BREAK} \n\n\nB\ntrail\n`)).toEqual([
      '  lead\nA',
      'B\ntrail\n',
    ]);
  });

  it('drops empty pieces: doubled, leading and trailing breaks send nothing', () => {
    expect(splitTextAtMessageBreaks(`${BREAK}\nA\n${BREAK}\n${BREAK}\nB\n${BREAK}`)).toEqual([
      'A',
      'B',
    ]);
    expect(splitTextAtMessageBreaks(`${BREAK}`)).toEqual([]);
    expect(splitTextAtMessageBreaks(`\n${BREAK}\n \n${BREAK}\n`)).toEqual([]);
  });

  it('splits at the closing spelling exactly as at the token (con-t01 r2)', () => {
    // The model "closed" each piece as well as opening the next one.
    const r2 = [
      'Café hours: 8 to 4 on weekdays.',
      CLOSE,
      BREAK,
      'Reminder: the milk supplier comes Thursday.',
      CLOSE,
      BREAK,
      'Rota: Sam covers Saturday.',
      CLOSE,
    ].join('\n');
    expect(splitTextAtMessageBreaks(r2)).toEqual([
      'Café hours: 8 to 4 on weekdays.',
      'Reminder: the milk supplier comes Thursday.',
      'Rota: Sam covers Saturday.',
    ]);
    expect(splitTextAtMessageBreaks(`one\n${CLOSE}\ntwo`)).toEqual(['one', 'two']);
    expect(splitTextAtMessageBreaks(`${CLOSE}`)).toEqual([]);
  });

  it('keeps a quoted or fenced closing spelling as text', () => {
    expect(splitTextAtMessageBreaks('inline `</next-message>` mention')).toBeNull();
    expect(splitTextAtMessageBreaks(`\`\`\`\n${CLOSE}\n\`\`\``)).toBeNull();
  });

  it('never splits inside a fenced code block', () => {
    const fenced = `look:\n\`\`\`\n${BREAK}\n\`\`\`\nafter\n${BREAK}\nreal`;
    expect(splitTextAtMessageBreaks(fenced)).toEqual([
      `look:\n\`\`\`\n${BREAK}\n\`\`\`\nafter`,
      'real',
    ]);
    // ~~~ fences and longer markers behave the same.
    expect(splitTextAtMessageBreaks(`~~~~\n${BREAK}\n~~~~`)).toBeNull();
  });

  it('treats everything after an unclosed fence as content', () => {
    expect(splitTextAtMessageBreaks(`\`\`\`\n${BREAK}\nstill code`)).toBeNull();
    expect(splitTextAtMessageBreaks(`A\n${BREAK}\n\`\`\`\n${BREAK}\nnever closed`)).toEqual([
      'A',
      `\`\`\`\n${BREAK}\nnever closed`,
    ]);
  });

  it('collapses breaks past the allowance into paragraph breaks', () => {
    const pieces = Array.from({ length: 12 }, (_, index) => `p${index + 1}`);
    const split = splitTextAtMessageBreaks(pieces.join(`\n${BREAK}\n`));
    expect(split).toHaveLength(MESSAGE_BREAK_MAX_MESSAGES);
    expect(split?.slice(0, 7)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
    expect(split?.at(-1)).toBe('p8\n\np9\n\np10\n\np11\n\np12');
  });

  it('honours a smaller allowance', () => {
    expect(splitTextAtMessageBreaks(`a\n${BREAK}\nb\n${BREAK}\nc`, 2)).toEqual(['a', 'b\n\nc']);
    expect(splitTextAtMessageBreaks(`a\n${BREAK}\nb`, 1)).toEqual(['a\n\nb']);
  });
});

describe('splitPartsAtMessageBreaks', () => {
  const text = (value: string) => ({ type: 'text', text: value, state: 'done' });
  const tool = { type: 'tool-call', toolCallId: 'call-1' };

  it('returns null when nothing changes, preserving object identity', () => {
    const parts = [text('hello'), tool];
    expect(splitPartsAtMessageBreaks(parts)).toBeNull();
  });

  it('splits a text part into message groups and keeps extra part fields', () => {
    const groups = splitPartsAtMessageBreaks([text(`one\n${BREAK}\ntwo`)]);
    expect(groups).toEqual([
      [{ type: 'text', text: 'one', state: 'done' }],
      [{ type: 'text', text: 'two', state: 'done' }],
    ]);
  });

  it('keeps non-text parts with the message open where they occur', () => {
    const groups = splitPartsAtMessageBreaks([text(`one\n${BREAK}\ntwo`), tool, text('three')]);
    expect(groups).toEqual([[text('one')], [text('two'), tool, text('three')]]);
  });

  it('drops a tail break without opening an empty message', () => {
    const groups = splitPartsAtMessageBreaks([text(`one\n${BREAK}`), tool]);
    expect(groups).toEqual([[text('one'), tool]]);
  });

  it('drops a head break without splitting around the part boundary', () => {
    const groups = splitPartsAtMessageBreaks([text('one'), text(`${BREAK}\ntwo`)]);
    expect(groups).toEqual([[text('one'), text('two')]]);
  });

  it('keeps an emptied text part empty, matching the stream side byte for byte', () => {
    const groups = splitPartsAtMessageBreaks([text(`${BREAK}`), tool]);
    expect(groups).toEqual([[text(''), tool]]);
  });

  it('caps the total messages one source message may become', () => {
    const pieces = Array.from({ length: 12 }, (_, index) => `p${index + 1}`);
    const groups = splitPartsAtMessageBreaks([text(pieces.join(`\n${BREAK}\n`))]);
    expect(groups).toHaveLength(MESSAGE_BREAK_MAX_MESSAGES);
    expect(groups?.at(-1)).toEqual([text('p8\n\np9\n\np10\n\np11\n\np12')]);
  });

  it('spends the cap across parts, not per part', () => {
    const many = (label: string) =>
      text(Array.from({ length: 6 }, (_, index) => `${label}${index + 1}`).join(`\n${BREAK}\n`));
    const groups = splitPartsAtMessageBreaks([many('a'), many('b')]);
    expect(groups).toHaveLength(MESSAGE_BREAK_MAX_MESSAGES);
  });
});

describe('messageBreakContinuationId', () => {
  it('derives ids that stay inside the runtime id alphabet', () => {
    const base = `assistant-msg-${'a'.repeat(32)}`;
    const second = messageBreakContinuationId(base, 2);
    expect(second).toBe(`${base}-m2`);
    expect(runtimeIdSchema.safeParse(second).success).toBe(true);
    expect(runtimeIdSchema.safeParse(messageBreakContinuationId(base, 8)).success).toBe(true);
  });
});
