import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { approvalResumeUiMessage } from '../turn-approval-resume.js';

const seed: UIMessage = { id: 'assistant-1', role: 'assistant', parts: [] };
function request(approvalId: string, toolCallId: string, automatic = false): ModelMessage {
  return {
    role: 'assistant',
    content: [
      { type: 'tool-call', toolCallId, toolName: 'fs.write', input: {} },
      { type: 'tool-approval-request', approvalId, toolCallId, isAutomatic: automatic },
    ],
  };
}
function response(approvalId: string, approved: boolean): Extract<ModelMessage, { role: 'tool' }> {
  return { role: 'tool', content: [{ type: 'tool-approval-response', approvalId, approved }] };
}
function result(toolCallId: string): Extract<ModelMessage, { role: 'tool' }> {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId,
        toolName: 'fs.write',
        output: { type: 'execution-denied' },
      },
    ],
  };
}
function replay(messages: ModelMessage[]) {
  return approvalResumeUiMessage({ messages, privateUiMessage: seed, uiMessages: [] });
}

describe('approval replay selection', () => {
  it.each([true, false])('replays an unsettled explicit answer (%s)', (approved) => {
    expect(replay([request('approval-1', 'call-1'), response('approval-1', approved)])).toBe(seed);
  });

  it('does not replay a canonical automatic denial already settled in the same message', () => {
    const answer = response('approval-1', false);
    const settled = result('call-1');
    expect(
      replay([
        request('approval-1', 'call-1', true),
        { role: 'tool', content: [...answer.content, ...settled.content] },
      ])
    ).toBeUndefined();
  });

  it('finds a settled result in an earlier tool message', () => {
    expect(
      replay([
        request('approval-1', 'call-1', true),
        result('call-1'),
        response('approval-1', false),
      ])
    ).toBeUndefined();
  });

  it.each([true, false])('keeps a pending sibling after another result (%s)', (approved) => {
    expect(
      replay([
        request('approval-1', 'call-1', true),
        request('approval-2', 'call-2'),
        response('approval-1', false),
        response('approval-2', approved),
        result('call-1'),
      ])
    ).toBe(seed);
  });

  it('does not borrow a result from before a new approval reused the call id', () => {
    expect(
      replay([
        request('old-approval', 'call-1', true),
        response('old-approval', false),
        result('call-1'),
        request('new-approval', 'call-1'),
        response('new-approval', true),
      ])
    ).toBe(seed);
  });

  it('keeps unmatched responses on the existing replay validation path', () => {
    expect(replay([response('unknown-approval', true)])).toBe(seed);
  });
});
