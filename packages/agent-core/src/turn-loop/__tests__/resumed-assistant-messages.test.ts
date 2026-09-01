// The split D-63 §4.2 rests on, at the one place it is decidable: the pure
// function. The end-to-end legs (multi-call-approvals, the desktop store tests)
// drive ONE gate; a turn that passes two gates is ordinary use — approve a
// write, and the agent asks to write again — and it is where a "replace the last
// message" rule silently duplicates or drops a message.

import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { resumedAssistantMessages } from '../resumed-assistant-messages.js';

const message = (id: string, ...parts: readonly string[]): UIMessage =>
  ({
    id,
    role: 'assistant',
    parts: parts.map((text) => ({ type: 'text', text })),
  }) as UIMessage;

const shape = (messages: readonly UIMessage[]) =>
  messages.map((entry) => [
    entry.id,
    entry.parts.map((part) => (part.type === 'text' ? part.text : part.type)),
  ]);

describe('resumedAssistantMessages', () => {
  it('splits the resumed message at the seed, keeping the asking message intact', () => {
    const asked = message('msg-asked', 'May I write the report?');
    expect(
      shape(
        resumedAssistantMessages({
          priorMessages: [message('msg-earlier', 'Reading the folder.'), asked],
          seed: asked,
          resumed: message('msg-asked', 'May I write the report?', 'Written.'),
          postResumeMessageId: 'msg-after',
        })
      )
    ).toEqual([
      ['msg-earlier', ['Reading the folder.']],
      ['msg-asked', ['May I write the report?']],
      ['msg-after', ['Written.']],
    ]);
  });

  it('adds nothing when the resume produced no words of its own', () => {
    const asked = message('msg-asked', 'May I write?');
    expect(
      shape(
        resumedAssistantMessages({
          priorMessages: [asked],
          seed: asked,
          resumed: message('msg-asked', 'May I write?'),
          postResumeMessageId: 'msg-after',
        })
      )
    ).toEqual([['msg-asked', ['May I write?']]]);
  });

  /**
   * The second gate. The seed is the collector's private copy of EVERYTHING the
   * step has produced — both messages of the first resume — so the split has to
   * recognise a run of trailing messages, not just the last one. Replacing the
   * last message alone would have folded the first resume's words back into the
   * message that asked, under a duplicate id.
   */
  it('re-splits correctly when a turn passes a second gate', () => {
    const asked = message('msg-asked', 'May I write A?');
    const afterFirst = message('msg-after-1', 'Wrote A. May I write B?');
    expect(
      shape(
        resumedAssistantMessages({
          priorMessages: [asked, afterFirst],
          // The private seed carries both messages' parts as one message.
          seed: message('msg-asked', 'May I write A?', 'Wrote A. May I write B?'),
          resumed: message(
            'msg-asked',
            'May I write A?',
            'Wrote A. May I write B?',
            'Wrote B too.'
          ),
          postResumeMessageId: 'msg-after-2',
        })
      )
    ).toEqual([
      ['msg-asked', ['May I write A?']],
      ['msg-after-1', ['Wrote A. May I write B?']],
      ['msg-after-2', ['Wrote B too.']],
    ]);
  });

  it('falls back to continuing the last message when the seed matches no run', () => {
    expect(
      shape(
        resumedAssistantMessages({
          priorMessages: [message('msg-1', 'a'), message('msg-2', 'b')],
          // Three parts: a seed no arrangement of the messages above adds up to.
          seed: message('msg-2', 'b', 'c', 'd'),
          resumed: message('msg-2', 'b', 'and then'),
          postResumeMessageId: 'msg-after',
        })
      )
    ).toEqual([
      ['msg-1', ['a']],
      ['msg-2', ['b']],
      ['msg-after', ['and then']],
    ]);
  });
});
