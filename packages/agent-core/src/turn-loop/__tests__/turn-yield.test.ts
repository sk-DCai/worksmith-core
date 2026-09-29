// The resume-side yield predicate, over the durable message history the loop
// and the step runner both read. The real-SDK half lives in
// ask-user-resume-yield.test.ts; these fixtures pin the FALSE side — the
// histories where a resume must NOT silence the model — which the real runner
// cannot cheaply drive (a prior-turn card, an unanswered sibling card).

import { createSafeToolError } from '@worksmith/protocol';
import type { JSONValue, ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { resumeYieldsTurnToUser } from '../turn-yield.js';

const ASK = 'ask_user';
const WRITE = 'fs.write';

function assistantStep(
  calls: readonly { readonly id: string; readonly name: string; readonly gated?: boolean }[]
): ModelMessage {
  return {
    role: 'assistant',
    content: [
      ...calls.map((call) => ({
        type: 'tool-call' as const,
        toolCallId: call.id,
        toolName: call.name,
        input: {},
      })),
      ...calls
        .filter((call) => call.gated)
        .map((call) => ({
          type: 'tool-approval-request' as const,
          approvalId: `approval-${call.id}`,
          toolCallId: call.id,
        })),
    ],
  };
}

function settled(id: string, name: string, output: JSONValue = { presented: true }): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: name,
        output: { type: 'json', value: output },
      },
    ],
  };
}

function errored(id: string, name: string): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: name,
        output: { type: 'error-text', value: 'boom' },
      },
    ],
  };
}

function answered(id: string, approved: boolean): ModelMessage {
  return {
    role: 'tool',
    content: [{ type: 'tool-approval-response', approvalId: `approval-${id}`, approved }],
  };
}

const user = (text: string): ModelMessage => ({ role: 'user', content: text });

// The input-seam refusal (tool-input-problems.ts): a `json` result that is a failure.
const inputRefusal: JSONValue = {
  ok: false,
  error: { ...createSafeToolError('tool_input_invalid') },
  problems: [{ field: 'question', rule: 'required', message: 'This field is required.' }],
};

describe('resumeYieldsTurnToUser', () => {
  it('yields when the approved call is itself the question', () => {
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        assistantStep([{ id: 'ask', name: ASK, gated: true }]),
        answered('ask', true),
      ])
    ).toBe(true);
  });

  it('does not yield on a DENIED question: no card exists, the model responds', () => {
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        assistantStep([{ id: 'ask', name: ASK, gated: true }]),
        answered('ask', false),
      ])
    ).toBe(false);
  });

  it('does not yield once the approved question REPLAYED into an error: no card was shown', () => {
    // The post-step shape: the approval response is followed by the replayed
    // result. A result now exists, so the optimistic "approved" branch is
    // skipped and only a genuine output counts.
    const step = assistantStep([{ id: 'ask', name: ASK, gated: true }]);
    expect(
      resumeYieldsTurnToUser([user('go'), step, answered('ask', true), errored('ask', ASK)])
    ).toBe(false);
    expect(
      resumeYieldsTurnToUser([user('go'), step, answered('ask', true), settled('ask', ASK)])
    ).toBe(true);
  });

  it('yields when the question settled live and the gated companion is answered either way', () => {
    const step = assistantStep([
      { id: 'write', name: WRITE, gated: true },
      { id: 'ask', name: ASK },
    ]);
    expect(
      resumeYieldsTurnToUser([user('go'), step, settled('ask', ASK), answered('write', true)])
    ).toBe(true);
    expect(
      resumeYieldsTurnToUser([user('go'), step, settled('ask', ASK), answered('write', false)])
    ).toBe(true);
  });

  it('does not yield when the live question errored: no card was shown', () => {
    const step = assistantStep([
      { id: 'write', name: WRITE, gated: true },
      { id: 'ask', name: ASK },
    ]);
    expect(
      resumeYieldsTurnToUser([user('go'), step, errored('ask', ASK), answered('write', true)])
    ).toBe(false);
  });

  it('does not yield when a malformed question beside the approved call was refused at the input seam', () => {
    const step = assistantStep([
      { id: 'write', name: WRITE, gated: true },
      { id: 'ask', name: ASK },
    ]);
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        step,
        settled('ask', ASK, inputRefusal),
        answered('write', true),
      ])
    ).toBe(false);
    expect(
      resumeYieldsTurnToUser([user('go'), step, settled('ask', ASK), answered('write', true)])
    ).toBe(true);
  });

  it('does not yield when a malformed colleague request beside the approved call was refused', () => {
    const REQUEST = 'request_from_agent';
    const step = assistantStep([
      { id: 'write', name: WRITE, gated: true },
      { id: 'req', name: REQUEST },
    ]);
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        step,
        settled('req', REQUEST, inputRefusal),
        answered('write', true),
      ])
    ).toBe(false);
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        step,
        settled('req', REQUEST, { waiting: true }),
        answered('write', true),
      ])
    ).toBe(true);
  });

  it('does not yield while a sibling card is still unanswered (F-62 re-suspends instead)', () => {
    const step = assistantStep([
      { id: 'ask', name: ASK, gated: true },
      { id: 'write', name: WRITE, gated: true },
    ]);
    expect(resumeYieldsTurnToUser([user('go'), step, answered('ask', true)])).toBe(false);
  });

  it('ignores a question settled in a PRIOR turn when a later approval resumes', () => {
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        assistantStep([{ id: 'ask', name: ASK }]),
        settled('ask', ASK),
        user('Expenses'),
        assistantStep([{ id: 'write', name: WRITE, gated: true }]),
        answered('write', true),
      ])
    ).toBe(false);
  });

  it('is false for a history that is not resuming an approval at all', () => {
    expect(
      resumeYieldsTurnToUser([
        user('go'),
        assistantStep([{ id: 'ask', name: ASK }]),
        settled('ask', ASK),
      ])
    ).toBe(false);
    expect(resumeYieldsTurnToUser([user('go')])).toBe(false);
    expect(resumeYieldsTurnToUser([])).toBe(false);
  });
});
