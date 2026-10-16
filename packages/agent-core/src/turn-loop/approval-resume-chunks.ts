import { pendingAnsweredToolApprovals } from './pending-tool-approvals.js';
/**
 * Reading and rebuilding the durable approval state a dispatch resumes from.
 *
 * These are the pure functions the SDK runner uses to answer three questions
 * about a checkpoint's message history, none of which involve the provider:
 *
 *  - is there still an approval this run ASKED FOR and nobody answered
 *    ({@link nextUnansweredApproval}) — if so the run must ask again rather
 *    than dispatch;
 *  - what does the provider prompt look like once sequential approval answers
 *    are normalized ({@link mergeTrailingToolMessages});
 *  - what lifecycle chunks does a RESET stream generation owe its durable
 *    stream before the SDK's resumed tool output arrives
 *    ({@link approvalResetLifecyclePrefix}).
 *
 * They live beside the runner rather than inside it because they are decided
 * entirely from durable history: they take no abort signal, open no stream, and
 * have no idea a provider exists.
 */

import type { ModelMessage, UIMessageChunk } from 'ai';
import type { ModelStepInput, ModelStepResult, SuspensionInfo } from './types.js';
import { vendorChunkFromMirror } from './vendor-chunk.js';

/** A `tool-approval-request` part carried on a durable assistant message. */
interface DurableApprovalRequest {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly isAutomatic: boolean;
}

function messageParts(message: ModelMessage): readonly unknown[] {
  return Array.isArray(message.content) ? message.content : [];
}

function partRecord(part: unknown): Record<string, unknown> | null {
  return part !== null && typeof part === 'object' ? (part as Record<string, unknown>) : null;
}

/**
 * The next approval this run has ASKED FOR and not yet been answered on.
 *
 * The durable checkpoint is the whole story: an assistant message carries one
 * `tool-approval-request` per gated call of that step, and each answer appends
 * a `tool-approval-response` naming its approval id. Anything requested,
 * unanswered, and without a tool result is a question still owed to the user.
 * Automatic requests are the SDK's bookkeeping for statuses that resolved
 * inside the step (a ruleset deny) and always carry their own response.
 */
export function nextUnansweredApproval(
  messages: readonly ModelMessage[]
): SuspensionInfo | undefined {
  const requests: DurableApprovalRequest[] = [];
  const toolNameByCallId = new Map<string, string>();
  const answered = new Set<string>();
  const resulted = new Set<string>();
  for (const message of messages) {
    for (const part of messageParts(message)) {
      const record = partRecord(part);
      if (record === null) continue;
      if (
        message.role === 'assistant' &&
        record.type === 'tool-call' &&
        typeof record.toolCallId === 'string' &&
        typeof record.toolName === 'string'
      ) {
        toolNameByCallId.set(record.toolCallId, record.toolName);
        continue;
      }
      if (
        message.role === 'assistant' &&
        record.type === 'tool-approval-request' &&
        typeof record.approvalId === 'string' &&
        typeof record.toolCallId === 'string'
      ) {
        requests.push({
          approvalId: record.approvalId,
          toolCallId: record.toolCallId,
          isAutomatic: record.isAutomatic === true,
        });
        continue;
      }
      if (message.role !== 'tool') continue;
      if (record.type === 'tool-approval-response' && typeof record.approvalId === 'string') {
        answered.add(record.approvalId);
      }
      if (record.type === 'tool-result' && typeof record.toolCallId === 'string') {
        resulted.add(record.toolCallId);
      }
    }
  }
  for (const request of requests) {
    if (request.isAutomatic) continue;
    if (answered.has(request.approvalId)) continue;
    if (resulted.has(request.toolCallId)) continue;
    const toolName = toolNameByCallId.get(request.toolCallId);
    if (toolName === undefined) continue;
    return {
      kind: 'approval',
      approvalId: request.approvalId,
      toolName,
      toolCallId: request.toolCallId,
    };
  }
  return undefined;
}

/**
 * Collapse the trailing run of consecutive tool messages into one. The durable
 * checkpoint appends exactly one message per approval answer; the SDK's resume
 * collector reads the LAST message only. See the call site.
 */
export function mergeTrailingToolMessages(
  messages: readonly ModelMessage[]
): readonly ModelMessage[] {
  let first = messages.length;
  while (first > 0 && messages[first - 1]?.role === 'tool') first -= 1;
  if (messages.length - first < 2) return messages;
  const content = messages
    .slice(first)
    .flatMap((message) => (message.role === 'tool' ? [...message.content] : []));
  return [...messages.slice(0, first), { role: 'tool', content }];
}

/**
 * SDK 7.0.113 re-emits denied output even when history already holds its result.
 * That closure belongs to the earlier message, not a fresh UI collector. Derive
 * suppression from the same trailing tool message the SDK reads, so restarts do
 * not depend on process-local lifecycle state. Unsettled responses never enter
 * the set. A new invocation with a reused id must receive its own output.
 */
export function createSettledDenialReplayFilter(
  messages: readonly ModelMessage[]
): (chunk: UIMessageChunk) => boolean {
  const settled = new Set<string>();
  const last = mergeTrailingToolMessages(messages).at(-1);
  if (last?.role === 'tool') {
    for (const part of last.content) {
      if (part.type !== 'tool-result') continue;
      if (part.output.type === 'execution-denied') settled.add(part.toolCallId);
      else settled.delete(part.toolCallId);
    }
  }
  return (chunk) => {
    if (
      chunk.type === 'tool-input-start' ||
      chunk.type === 'tool-input-available' ||
      chunk.type === 'tool-input-error'
    ) {
      settled.delete(chunk.toolCallId);
    }
    return chunk.type !== 'tool-output-denied' || !settled.has(chunk.toolCallId);
  };
}

/**
 * Rebuild the approval/tool prefix a reset stream generation needs before the
 * SDK's resumed tool-output chunk. The collector receives none of these chunks:
 * it already has the suspended UIMessage seed. They exist only to make the new
 * durable/public generation self-contained after a provider retry reset.
 *
 * EVERY answered approval is replayed, not just the last one: a step that raised
 * two cards resumes with two responses in its history, and a prefix carrying one
 * of them would leave the reset generation's durable stream describing a call
 * whose output it is about to receive (F-62).
 */
export function approvalResetLifecyclePrefix(input: ModelStepInput): readonly UIMessageChunk[] {
  const pendingIds = new Set(
    [...pendingAnsweredToolApprovals(input.messages).values()].map(
      (response) => response.approvalId
    )
  );
  for (const part of input.resumeUiMessage?.parts ?? []) {
    const approval = (part as { approval?: { id?: string } }).approval;
    if (approval?.id) pendingIds.add(approval.id);
  }
  const allResponses = input.messages
    .flatMap((message) =>
      message.role === 'tool' && Array.isArray(message.content) ? message.content : []
    )
    .filter(
      (
        part
      ): part is {
        readonly type: 'tool-approval-response';
        readonly approvalId: string;
        readonly approved: boolean;
        readonly reason?: string;
      } =>
        typeof part === 'object' &&
        part !== null &&
        part.type === 'tool-approval-response' &&
        typeof part.approvalId === 'string' &&
        typeof part.approved === 'boolean'
    );
  const responses = [
    ...new Map(
      allResponses
        .filter((response) => pendingIds.has(response.approvalId))
        .map((response) => [response.approvalId, response])
    ).values(),
  ];
  if (responses.length === 0) throw new TypeError('Approval resume response is missing');

  return [
    vendorChunkFromMirror({ type: 'start-step' }),
    ...responses.flatMap((response) => approvalResetCallChunks(input, response)),
  ];
}

function approvalResetCallChunks(
  input: ModelStepInput,
  response: {
    readonly approvalId: string;
    readonly approved: boolean;
    readonly reason?: string;
  }
): readonly UIMessageChunk[] {
  const toolPart = input.resumeUiMessage?.parts.find((part) => {
    if (typeof part !== 'object' || part === null) return false;
    const record = part as Record<string, unknown>;
    const approval = record.approval;
    return (
      typeof record.toolCallId === 'string' &&
      typeof approval === 'object' &&
      approval !== null &&
      (approval as { readonly id?: unknown }).id === response.approvalId &&
      Object.hasOwn(record, 'input')
    );
  }) as Record<string, unknown> | undefined;
  if (!toolPart) throw new TypeError('Approval resume tool state is missing');
  const type = toolPart.type;
  const toolName =
    type === 'dynamic-tool'
      ? toolPart.toolName
      : typeof type === 'string' && type.startsWith('tool-')
        ? type.slice('tool-'.length)
        : undefined;
  if (typeof toolName !== 'string' || toolName.length === 0) {
    throw new TypeError('Approval resume tool name is missing');
  }
  const toolCallId = toolPart.toolCallId;
  if (typeof toolCallId !== 'string') throw new TypeError('Approval resume call ID is missing');

  return [
    vendorChunkFromMirror({
      type: 'tool-input-start',
      toolCallId,
      toolName,
    }),
    vendorChunkFromMirror({
      type: 'tool-input-available',
      toolCallId,
      toolName,
      input: toolPart.input,
    }),
    vendorChunkFromMirror({
      type: 'tool-approval-request',
      approvalId: response.approvalId,
      toolCallId,
    }),
    vendorChunkFromMirror({
      type: 'tool-approval-response',
      approvalId: response.approvalId,
      approved: response.approved,
      ...(response.reason === undefined ? {} : { reason: response.reason }),
    }),
    ...(toolPart.state === 'output-available' && Object.hasOwn(toolPart, 'output')
      ? [
          vendorChunkFromMirror({
            type: 'tool-output-available',
            toolCallId,
            output: toolPart.output,
          }),
        ]
      : []),
  ];
}

/**
 * The approval this generation's SDK step is waiting on, if any.
 *
 * Automatic requests are the SDK's bookkeeping for `approved`/`denied` statuses
 * that already resolved inside this step — the run must ADVANCE, never suspend,
 * on those (a denied ruleset verdict is a typed denied tool output, not a
 * question for the user).
 */
export function approvalSuspensionFromSdkStep(
  content: readonly unknown[]
): ModelStepResult['suspension'] | undefined {
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const record = part as Record<string, unknown>;
    if (record.type !== 'tool-approval-request') continue;
    if (record.isAutomatic === true) continue;
    if (typeof record.approvalId !== 'string') continue;
    const toolCall = record.toolCall;
    if (toolCall === null || typeof toolCall !== 'object') continue;
    const call = toolCall as Record<string, unknown>;
    if (typeof call.toolName !== 'string' || typeof call.toolCallId !== 'string') continue;
    return {
      kind: 'approval',
      approvalId: record.approvalId,
      toolName: call.toolName,
      toolCallId: call.toolCallId,
    };
  }
  return undefined;
}
