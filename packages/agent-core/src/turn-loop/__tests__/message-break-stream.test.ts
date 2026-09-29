import { MESSAGE_BREAK_TOKEN, uiMessageChunkSequenceSchema } from '@worksmith/protocol';
import type { UIMessage, UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';

import { splitAssistantUiMessages } from '../message-break-messages.js';
import { createMessageBreakChunkTransform } from '../message-break-stream.js';

/**
 * F2, the live seam. One model step's streamed text splits into REAL message
 * lifecycles at `<next-message>` lines, and — the load-bearing invariant — it
 * splits at exactly the offsets the collected-side splitter cuts, whatever the
 * provider's delta chunking happened to be. A divergence here is a transcript
 * that disagrees with the stream the user watched.
 */

const BREAK = MESSAGE_BREAK_TOKEN;
/** The closing spelling models sometimes add after a piece; it is a break too. */
const CLOSE = '</next-message>';
/** con-t01 r2's shape: every piece closed with `</next-message>`, the next opened. */
const R2_TEXT = [
  'Café hours: 8 to 4 on weekdays.',
  CLOSE,
  BREAK,
  'Reminder: the milk supplier comes Thursday.',
  CLOSE,
  BREAK,
  'Rota: Sam covers Saturday.',
  CLOSE,
].join('\n');
const BASE_ID = 'assistant-msg-0123456789abcdef0123456789abcdef';

function runOf(text: string, chunkSize = Number.POSITIVE_INFINITY): readonly UIMessageChunk[] {
  const chunks: UIMessageChunk[] = [
    { type: 'start', messageId: BASE_ID },
    { type: 'start-step' },
    { type: 'text-start', id: 'txt-1' },
  ];
  for (let index = 0; index < text.length; index += chunkSize) {
    chunks.push({ type: 'text-delta', id: 'txt-1', delta: text.slice(index, index + chunkSize) });
  }
  if (text.length === 0) chunks.push({ type: 'text-delta', id: 'txt-1', delta: text });
  chunks.push({ type: 'text-end', id: 'txt-1' }, { type: 'finish-step' }, { type: 'finish' });
  return chunks;
}

function emitAll(chunks: readonly UIMessageChunk[]): readonly UIMessageChunk[] {
  const transform = createMessageBreakChunkTransform();
  return chunks.flatMap((chunk) => [...transform(chunk)]);
}

/** The messages the emitted stream describes, as `{id, text}` in order. */
function messagesOf(chunks: readonly UIMessageChunk[]): readonly { id: string; text: string }[] {
  const messages: { id: string; text: string }[] = [];
  for (const chunk of chunks) {
    if (chunk.type === 'start') {
      messages.push({ id: chunk.messageId ?? '', text: '' });
    }
    if (chunk.type === 'text-delta') {
      const open = messages.at(-1);
      if (open) open.text += chunk.delta;
    }
  }
  return messages;
}

/** The collected-side answer for the same step, via the shared splitter. */
function collectedMessages(text: string): readonly { id: string; text: string }[] {
  const collected: UIMessage = {
    id: BASE_ID,
    role: 'assistant',
    parts: [{ type: 'text', text, state: 'done' }],
  };
  return splitAssistantUiMessages([collected]).map((message) => ({
    id: message.id,
    text: message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
  }));
}

describe('createMessageBreakChunkTransform', () => {
  it('turns one step with break lines into that many message lifecycles', () => {
    const text = `Message one 👋\n${BREAK}\nMessage two ✨\n${BREAK}\nMessage three 🌿`;
    const emitted = emitAll(runOf(text));
    expect(messagesOf(emitted)).toEqual([
      { id: BASE_ID, text: 'Message one 👋' },
      { id: `${BASE_ID}-m2`, text: 'Message two ✨' },
      { id: `${BASE_ID}-m3`, text: 'Message three 🌿' },
    ]);
    // Each boundary is the full D-63 opening, so the stream stays a valid run.
    expect(() => uiMessageChunkSequenceSchema.parse(emitted)).not.toThrow();
  });

  it('leaves a single-message step byte-identical and untouched', () => {
    const text = 'Just one message.\n\nWith two paragraphs.';
    const emitted = emitAll(runOf(text, 3));
    expect(messagesOf(emitted)).toEqual([{ id: BASE_ID, text }]);
    expect(() => uiMessageChunkSequenceSchema.parse(emitted)).not.toThrow();
  });

  it('never splits inside a fenced code block, and preserves its bytes', () => {
    const text = `see:\n\`\`\`\n${BREAK}\nstill code\n\`\`\`\ndone`;
    expect(messagesOf(emitAll(runOf(text, 4)))).toEqual([{ id: BASE_ID, text }]);
  });

  it('flushes a near-miss token verbatim once a character rules it out', () => {
    const text = `wait\n<next-mess up\nend`;
    expect(messagesOf(emitAll(runOf(text, 2)))).toEqual([{ id: BASE_ID, text }]);
  });

  it('flushes an ordinary tag or `<3` line, which can never become the break', () => {
    const text = `hi\n</div>\n<3 thanks`;
    expect(messagesOf(emitAll(runOf(text, 1)))).toEqual([{ id: BASE_ID, text }]);
  });

  it('never streams a partial closing token that later becomes a break', () => {
    for (const chunkSize of [1, 2, 3, 5, 7, 1000]) {
      const emitted = emitAll(runOf(R2_TEXT, chunkSize));
      const deltas = emitted.flatMap((chunk) => (chunk.type === 'text-delta' ? [chunk.delta] : []));
      expect(deltas.join('')).not.toContain('<');
    }
  });

  it('splits the closing spelling into the same 3 messages the settle side makes', () => {
    const emitted = emitAll(runOf(R2_TEXT, 3));
    const streamed = messagesOf(emitted);
    expect(streamed).toEqual([
      { id: BASE_ID, text: 'Café hours: 8 to 4 on weekdays.' },
      { id: `${BASE_ID}-m2`, text: 'Reminder: the milk supplier comes Thursday.' },
      { id: `${BASE_ID}-m3`, text: 'Rota: Sam covers Saturday.' },
    ]);
    expect(streamed).toEqual(collectedMessages(R2_TEXT));
    expect(() => uiMessageChunkSequenceSchema.parse(emitted)).not.toThrow();
  });

  it('drops a trailing break without opening an empty message', () => {
    const emitted = emitAll(runOf(`All done.\n${BREAK}\n`));
    expect(messagesOf(emitted)).toEqual([{ id: BASE_ID, text: 'All done.' }]);
    expect(() => uiMessageChunkSequenceSchema.parse(emitted)).not.toThrow();
  });

  it('swallows a head break: the first real piece keeps the base id', () => {
    const emitted = emitAll(runOf(`${BREAK}\nHello.`));
    expect(messagesOf(emitted)).toEqual([{ id: BASE_ID, text: 'Hello.' }]);
  });

  it('caps the messages one step may become, folding the rest together', () => {
    const text = Array.from({ length: 12 }, (_, index) => `p${index + 1}`).join(`\n${BREAK}\n`);
    const messages = messagesOf(emitAll(runOf(text)));
    expect(messages).toHaveLength(8);
    expect(messages.at(-1)?.text).toBe('p8\n\np9\n\np10\n\np11\n\np12');
  });

  it('cuts at the same offsets as the collected splitter for every chunking', () => {
    const corpus = [
      `Message one 👋\n${BREAK}\nMessage two ✨\n${BREAK}\nMessage three 🌿`,
      `  lead\nA  \n\n ${BREAK} \n\n\nB\ntrail\n`,
      `${BREAK}\nA\n${BREAK}\n${BREAK}\nB\n${BREAK}`,
      `see:\n\`\`\`\n${BREAK}\ncode\n\`\`\`\nafter\n${BREAK}\nreal`,
      `A\n${BREAK}\n\`\`\`\n${BREAK}\nnever closed`,
      `plain text with no break at all\n\nsecond paragraph`,
      `close call\n<next-message>extra\nand ${BREAK} inline`,
      `crlf\r\n${BREAK}\r\nsecond`,
      Array.from({ length: 11 }, (_, index) => `piece ${index + 1}`).join(`\n${BREAK}\n`),
      // The adversarial-review divergence classes: classification must read the
      // ORIGINAL line even when the seam withholds its indentation from output.
      `A\n${BREAK}\n    ${BREAK}\nB`, // indented token after a seam stays text
      `A\n${BREAK}\n    \`\`\`\n${BREAK}\nX`, // indented non-fence after a seam
      `A\n${BREAK}\n\t${BREAK}\nB`, // tab-indented token stays text
      `see:\n\`\`\`\ncode\n\`\`\`\n${BREAK}\nafter`, // break directly after a fence close
      R2_TEXT, // the closing spelling, doubled with the token
      `one\n  ${CLOSE}  \r\ntwo\n    ${CLOSE}\nthree`, // indented four stays text
      `see:\n\`\`\`\n${CLOSE}\n\`\`\`\nand \`${CLOSE}\` quoted\n</div>\n<3`,
    ];
    for (const text of corpus) {
      const expected = collectedMessages(text);
      for (const chunkSize of [1, 2, 3, 5, 7, 1000]) {
        const streamed = messagesOf(emitAll(runOf(text, chunkSize)));
        // BYTE-exact, ids included: seam 1 mirrors the stream and seam 2
        // re-splits the checkpoint, and the two must write identical rows.
        expect(streamed, `text=${JSON.stringify(text)} chunk=${chunkSize}`).toEqual(expected);
      }
    }
  });

  it('keeps ids stable across chunkings — the durable coordinate contract', () => {
    const text = `a\n${BREAK}\nb\n${BREAK}\nc`;
    const one = messagesOf(emitAll(runOf(text, 1))).map((message) => message.id);
    const whole = messagesOf(emitAll(runOf(text))).map((message) => message.id);
    expect(one).toEqual(whole);
    expect(one).toEqual([BASE_ID, `${BASE_ID}-m2`, `${BASE_ID}-m3`]);
  });
});
