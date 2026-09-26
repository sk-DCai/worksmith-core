// L1-7d: the chunks that put a run's finished steps back at the head of a
// stream generation a provider retry reset.
//
// A `provider_retry` reset empties the live view (the durable stream's current
// generation). The steps that finished before the retried one are not being
// retried, so they must not vanish: the retried dispatch writes these chunks
// first, through the same durable path as its own, and only then its own
// `start`. The checkpoint's UI messages are the source because they are exactly
// what those steps produced, and they survive the reset unchanged.
//
// The AI SDK has a stream-to-message reader (`readUIMessageStream`) but no
// message-to-stream writer, so this is that inverse, for the part types a model
// step produces. The chunks are raw: the runner's persist path sanitises them,
// bounds tool payloads, re-synthesises tool-input deltas and applies the
// message breaks, as it does for the model's own chunks.

import type { UIMessage, UIMessageChunk } from 'ai';
import { splitUtf8 } from './public-tool-input.js';
import type { ModelStepInput } from './types.js';

/** A tool part of either shape, read structurally: `tool-<name>` or `dynamic-tool`. */
interface ToolPartRecord {
  readonly type: string;
  readonly toolName?: string;
  readonly toolCallId: string;
  readonly state: string;
  readonly input?: unknown;
  readonly rawInput?: unknown;
  readonly output?: unknown;
  readonly approval?: {
    readonly id: string;
    readonly approved?: boolean;
    readonly reason?: string;
  };
}

/**
 * Every settled message as the chunk lifecycle that first streamed it, one
 * `start` each (D-63). A resumed approval's suspended message is left out: the
 * approval reset prefix already rebuilds it after the dispatch's own `start`.
 */
export function settledStepsReplay(
  input: Pick<ModelStepInput, 'settledUiMessages' | 'resumeUiMessage'>
): UIMessageChunk[] {
  return (input.settledUiMessages ?? [])
    .filter((message) => message.id !== input.resumeUiMessage?.id)
    .flatMap(messageChunks);
}

function messageChunks(message: UIMessage): UIMessageChunk[] {
  const chunks: UIMessageChunk[] = [
    {
      type: 'start',
      messageId: message.id,
      ...(message.metadata === undefined ? {} : { messageMetadata: message.metadata }),
    },
  ];
  let stepOpen = false;
  message.parts.forEach((part, index) => {
    if (part.type === 'step-start') {
      if (stepOpen) chunks.push({ type: 'finish-step' });
      chunks.push({ type: 'start-step' });
      stepOpen = true;
      return;
    }
    const content = partChunks(part, `settled-${index}`);
    if (content.length === 0) return;
    if (!stepOpen) chunks.push({ type: 'start-step' });
    stepOpen = true;
    chunks.push(...content);
  });
  if (stepOpen) chunks.push({ type: 'finish-step' });
  return chunks;
}

function partChunks(part: UIMessage['parts'][number], fallbackId: string): UIMessageChunk[] {
  const id = 'id' in part && typeof part.id === 'string' ? part.id : fallbackId;
  switch (part.type) {
    case 'text':
      return [
        { type: 'text-start', id },
        ...deltas(part.text).map((delta) => ({ type: 'text-delta' as const, id, delta })),
        { type: 'text-end', id },
      ];
    case 'reasoning':
      return [
        { type: 'reasoning-start', id },
        ...deltas(part.text).map((delta) => ({ type: 'reasoning-delta' as const, id, delta })),
        { type: 'reasoning-end', id },
      ];
    case 'file':
      return [{ type: 'file', url: part.url, mediaType: part.mediaType }];
    case 'source-url':
      return [
        {
          type: 'source-url',
          sourceId: part.sourceId,
          url: part.url,
          ...(part.title === undefined ? {} : { title: part.title }),
        },
      ];
    case 'source-document':
      return [
        {
          type: 'source-document',
          sourceId: part.sourceId,
          mediaType: part.mediaType,
          title: part.title,
          ...(part.filename === undefined ? {} : { filename: part.filename }),
        },
      ];
    default:
      break;
  }
  if (part.type.startsWith('data-') && 'data' in part) {
    return [
      {
        type: part.type as `data-${string}`,
        ...('id' in part && typeof part.id === 'string' ? { id: part.id } : {}),
        data: part.data,
      },
    ];
  }
  if (part.type === 'dynamic-tool' || part.type.startsWith('tool-')) {
    return toolChunks(part as unknown as ToolPartRecord);
  }
  return [];
}

/** Empty text still opens and closes its part, as the model's own stream did. */
function deltas(text: string): string[] {
  return text.length === 0 ? [] : splitUtf8(text);
}

/** One tool row, replayed through every state it passed on the way to where it settled. */
function toolChunks(part: ToolPartRecord): UIMessageChunk[] {
  const dynamic = part.type === 'dynamic-tool';
  const toolName = dynamic ? part.toolName : part.type.slice('tool-'.length);
  if (typeof toolName !== 'string' || toolName.length === 0) return [];
  const { toolCallId, approval } = part;
  const named = { toolCallId, toolName, ...(dynamic ? { dynamic: true } : {}) };
  if (part.state === 'input-streaming') return [];
  if (part.state === 'output-error' && part.input === undefined) {
    // The call's arguments never validated: the SDK reported it as an input error.
    return [
      { type: 'tool-input-start', ...named },
      { type: 'tool-input-error', ...named, input: part.rawInput, errorText: '' },
    ];
  }
  const chunks: UIMessageChunk[] = [
    { type: 'tool-input-start', ...named },
    { type: 'tool-input-available', ...named, input: part.input },
  ];
  if (approval !== undefined) {
    chunks.push({ type: 'tool-approval-request', approvalId: approval.id, toolCallId });
    if (approval.approved !== undefined) {
      chunks.push({
        type: 'tool-approval-response',
        approvalId: approval.id,
        approved: approval.approved,
        ...(approval.reason === undefined ? {} : { reason: approval.reason }),
      });
    }
  }
  if (part.state === 'output-available') {
    chunks.push({ type: 'tool-output-available', toolCallId, output: part.output });
  } else if (part.state === 'output-error') {
    chunks.push({ type: 'tool-output-error', toolCallId, errorText: '' });
  } else if (part.state === 'output-denied') {
    chunks.push({ type: 'tool-output-denied', toolCallId });
  }
  return chunks;
}
