// L1-7d: the replay is the inverse of the SDK's own stream reader. A settled
// message read back from its replayed chunks is the same message, for every
// part a model step produces.
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';
import { settledStepsReplay } from '../settled-steps-replay.js';

async function read(chunks: readonly UIMessageChunk[]): Promise<UIMessage> {
  let last: UIMessage | undefined;
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  for await (const message of readUIMessageStream({ stream })) last = message;
  if (!last) throw new Error('no message');
  return last;
}

/** A two-step message as the SDK streamed it: prose, reasoning, tools in every settled state. */
const STREAMED: readonly UIMessageChunk[] = [
  { type: 'start', messageId: 'assistant-msg-1' },
  { type: 'start-step' },
  { type: 'reasoning-start', id: 'r' },
  { type: 'reasoning-delta', id: 'r', delta: 'Weighing it.' },
  { type: 'reasoning-end', id: 'r' },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Writing ' },
  { type: 'text-delta', id: 't', delta: 'two notes.' },
  { type: 'text-end', id: 't' },
  { type: 'tool-input-start', toolCallId: 'call-a', toolName: 'write_note' },
  { type: 'tool-input-available', toolCallId: 'call-a', toolName: 'write_note', input: { n: 1 } },
  { type: 'tool-output-available', toolCallId: 'call-a', output: 'written' },
  { type: 'tool-input-start', toolCallId: 'call-b', toolName: 'send_mail' },
  { type: 'tool-input-available', toolCallId: 'call-b', toolName: 'send_mail', input: {} },
  { type: 'tool-approval-request', approvalId: 'approval-b', toolCallId: 'call-b' },
  { type: 'tool-approval-response', approvalId: 'approval-b', approved: false, reason: 'no' },
  { type: 'tool-output-denied', toolCallId: 'call-b' },
  { type: 'finish-step' },
  { type: 'start-step' },
  { type: 'data-connection-drop', data: {} },
  {
    type: 'tool-input-start',
    toolCallId: 'call-c',
    toolName: 'mcp_lookup',
    dynamic: true,
  },
  {
    type: 'tool-input-available',
    toolCallId: 'call-c',
    toolName: 'mcp_lookup',
    input: { q: 'x' },
    dynamic: true,
  },
  { type: 'tool-output-error', toolCallId: 'call-c', errorText: '' },
  { type: 'finish-step' },
];

describe('settledStepsReplay', () => {
  it('rebuilds each settled message exactly as the SDK read it the first time', async () => {
    const original = await read(STREAMED);
    const second = { ...original, id: 'assistant-msg-2' };
    const replayed = settledStepsReplay({ settledUiMessages: [original, second] });

    expect(replayed.filter((chunk) => chunk.type === 'start')).toHaveLength(2);
    const firstEnd = replayed.findIndex(
      (chunk, index) => index > 0 && chunk.type === 'start'
    );
    expect(await read(replayed.slice(0, firstEnd))).toEqual(original);
    expect(await read(replayed.slice(firstEnd))).toEqual(second);
  });

  it('leaves out the suspended message an approval reset rebuilds itself', async () => {
    const original = await read(STREAMED);
    const replayed = settledStepsReplay({
      settledUiMessages: [original],
      resumeUiMessage: original,
    });
    expect(replayed).toEqual([]);
  });
});
