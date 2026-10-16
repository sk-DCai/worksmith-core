import type { ModelMessage } from 'ai';

/** Answered requests without a subsequent result, keyed by the exact unsent call. */
export function pendingAnsweredToolApprovals(messages: readonly ModelMessage[]) {
  const requests = new Map<string, string>();
  const responses = new Map<string, boolean>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (message.role === 'assistant' && part.type === 'tool-approval-request')
        requests.set(part.toolCallId, part.approvalId);
      if (message.role === 'tool' && part.type === 'tool-approval-response')
        responses.set(part.approvalId, part.approved);
      if (message.role === 'tool' && part.type === 'tool-result') requests.delete(part.toolCallId);
    }
  }
  return new Map(
    [...requests].flatMap(([callId, approvalId]) => {
      const approved = responses.get(approvalId);
      return approved === undefined ? [] : [[callId, { approvalId, approved }] as const];
    })
  );
}
