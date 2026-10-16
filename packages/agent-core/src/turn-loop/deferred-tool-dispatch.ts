import type { ModelMessage, UIMessage, UIMessageChunk } from 'ai';
import { ToolDispatchDeferredError } from '../tools/dispatch-deferral.js';
import { pendingAnsweredToolApprovals } from './pending-tool-approvals.js';
import type { ModelStepResult, SuspensionInfo } from './types.js';

/** Only errors created by the host may keep an unsent call pending. */
export class DeferredToolDispatches {
  readonly calls = new Map<string, ToolDispatchDeferredError>();
  constructor(
    readonly runId: string,
    readonly priorMessages: readonly ModelMessage[] = []
  ) {}

  observe(toolCallId: string, error: unknown): boolean {
    if (!(error instanceof ToolDispatchDeferredError)) return false;
    this.calls.set(toolCallId, error);
    return true;
  }

  approvalId(toolCallId: string, error: ToolDispatchDeferredError): string {
    return error.waiting.kind === 'approval'
      ? error.waiting.approvalId
      : `credit-${this.runId}-${toolCallId}`;
  }

  /** Replace the SDK's error chunk before collection/publication, never after it lands. */
  stream(source: ReadableStream<UIMessageChunk>): ReadableStream<UIMessageChunk> {
    return source.pipeThrough(
      new TransformStream({
        transform: (chunk, controller) => {
          if (this.calls.size > 0 && (chunk.type === 'finish-step' || chunk.type === 'finish'))
            return;
          const error =
            chunk.type === 'tool-output-error' ? this.calls.get(chunk.toolCallId) : undefined;
          if (!error || chunk.type !== 'tool-output-error') {
            controller.enqueue(chunk);
            return;
          }
          if (error.waiting.kind === 'approval')
            controller.enqueue({
              type: 'tool-approval-request',
              toolCallId: chunk.toolCallId,
              approvalId: error.waiting.approvalId,
            });
        },
      })
    );
  }

  result(result: ModelStepResult): ModelStepResult {
    if (this.calls.size === 0) return result;
    const pending = this.calls;
    const keep = (part: unknown) => {
      const p = part as { type?: string; toolCallId?: string };
      return !(
        p.toolCallId &&
        pending.has(p.toolCallId) &&
        ['tool-result', 'tool-error'].includes(p.type ?? '')
      );
    };
    const messages = result.responseMessages
      .map((message) => ({
        ...message,
        ...(Array.isArray(message.content) ? { content: message.content.filter(keep) } : {}),
      }))
      .filter(
        (message) => !Array.isArray(message.content) || message.content.length > 0
      ) as ModelMessage[];
    let suspension: SuspensionInfo | undefined = result.suspension;
    let waitingForCredit = false;
    let privateUiMessage = result.privateUiMessage
      ? structuredClone(result.privateUiMessage)
      : undefined;
    for (const [toolCallId, error] of pending) {
      const prior = pendingAnsweredToolApprovals(this.priorMessages).get(toolCallId);
      if (error.waiting.kind === 'credit' && prior?.approved) {
        // A real approval (or an earlier credit wait) already authorizes this exact call.
        // Keep that private replay identity instead of manufacturing another consent.
        waitingForCredit = true;
        continue;
      }
      const approvalId = this.approvalId(toolCallId, error);
      // A request may refer to the tool call in the earlier suspended message on replay.
      const assistant = messages.findLast((message) => message.role === 'assistant');
      const request = { type: 'tool-approval-request' as const, approvalId, toolCallId };
      if (assistant && Array.isArray(assistant.content)) assistant.content.push(request);
      else messages.push({ role: 'assistant', content: [request] });
      if (error.waiting.kind === 'approval') {
        suspension ??= {
          kind: 'approval',
          approvalId,
          toolCallId,
          toolName: toolNameFor(result, toolCallId),
        };
      } else {
        waitingForCredit = true;
        // This is an internal replay marker, never a user consent or an approval row.
        messages.push({
          role: 'tool',
          content: [{ type: 'tool-approval-response', approvalId, approved: true }],
        });
        if (privateUiMessage)
          privateUiMessage = {
            ...privateUiMessage,
            parts: privateUiMessage.parts.map((part) =>
              'toolCallId' in part && part.toolCallId === toolCallId
                ? {
                    ...part,
                    state: 'approval-responded',
                    approval: { id: approvalId, approved: true },
                  }
                : part
            ),
          } as UIMessage;
      }
    }
    const step = result.step as Record<string, unknown>;
    return {
      ...result,
      responseMessages: messages,
      ...(privateUiMessage ? { privateUiMessage } : {}),
      step: Object.fromEntries(
        Object.entries(step).map(([key, value]) => [
          key,
          [
            'content',
            'toolResults',
            'toolErrors',
            'staticToolResults',
            'dynamicToolResults',
          ].includes(key) && Array.isArray(value)
            ? value.filter(keep)
            : value,
        ])
      ),
      finishReason: 'tool-calls',
      ...(suspension ? { suspension } : {}),
      ...(waitingForCredit && !suspension ? { waitingForCredit: true } : {}),
    };
  }
}

function toolNameFor(result: ModelStepResult, toolCallId: string): string {
  const call = result.step.toolCalls?.find(
    (call) => (call as { toolCallId?: string }).toolCallId === toolCallId
  ) as { toolName?: string } | undefined;
  return call?.toolName ?? 'execute_capability';
}
