// How `inspect_output`'s pictures reach the model (L5-6, CL-180 Q2, CL-201).
//
// Bedrock's GPT-6 Sol refuses an image inside a tool result (400
// ValidationException), so the tool returns TEXT and its pictures travel out of
// band: the tool puts them here, keyed by its run and call, and the step runner
// adds them to the request it sends, as an app-authored user message right
// after that tool result (the SDK merges the two into one Converse user turn).
//
// THE GUARDS, and why each holds by construction:
// - Never the person's words: the message opens with the app's provenance line
//   and is added only to the outgoing request. It is never in a checkpoint, a
//   response message or the transcript, so nothing can later read it back as
//   something the person said.
// - Never teaching (S-1): memory is taught only by the run's person-authored
//   input (`personAuthoredPrompt`); these pictures never enter it.
// - Never instructions: the provenance line says the pictures are content to
//   check, and they sit after a tool result, where tool output belongs.
//
// SENT ONCE (cost, and L2-4's cached prefix). The pictures ride only the step
// right after their tool result — while that result is the request's last
// message, so a retried dispatch of that same step still carries them — and
// are evicted on the first request where it is not. Later steps never re-send
// them; in their place stands one fixed line saying the model saw a picture of
// that file and can look again (CL-869). The line is built from the tool result
// alone, so every later request carries the same bytes.
//
// THE THINKING GOES WITH THEM (HIST-1). The step that saw the pictures thought
// under them, and Claude Opus 5.5 replays a signed thinking block only under
// the exact history it was produced with. So on every request where an
// `inspect_output` result is no longer last, the next assistant message after it
// is sent without its reasoning. The rule reads only the messages, never the
// store, so a retry, a restart or the next turn sends the same bytes; the
// checkpoint keeps the model's message as it came back.
//
// The store is memory only and bounded. After a restart the pictures are gone;
// the tool's text result says to look again, and an in-flight run simply sees
// no picture, never a wrong one.

import { inspectOutputProvenance } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
import { withoutReasoning } from '../../shared/without-reasoning.js';
import type { InspectImage } from './inspect-port.js';

/** The tool id the model calls and every registration site keys on. */
export const INSPECT_OUTPUT_TOOL_NAME = 'inspect_output';

/** The pictures one call produced, and the words that name them. */
export interface ToolOutputImages {
  /** "report.pdf pages 1–3": what the provenance line names. */
  readonly label: string;
  readonly images: readonly InspectImage[];
}

export interface ToolOutputImageStore {
  put(runId: string, toolCallId: string, entry: ToolOutputImages): void;
  get(runId: string, toolCallId: string): ToolOutputImages | undefined;
  delete(runId: string, toolCallId: string): void;
}

/**
 * Pictures held at once across runs: two full calls. Each is sent once and
 * then evicted, so this bounds only the memory of calls not yet sent.
 */
export const TOOL_OUTPUT_IMAGE_CAPACITY = 16;

const keyOf = (runId: string, toolCallId: string) => `${runId}\0${toolCallId}`;

/** A bounded, oldest-first store of recent calls' pictures. */
export function createToolOutputImageStore(
  capacity: number = TOOL_OUTPUT_IMAGE_CAPACITY
): ToolOutputImageStore {
  const entries = new Map<string, ToolOutputImages>();
  const held = () => [...entries.values()].reduce((sum, entry) => sum + entry.images.length, 0);
  return {
    put(runId, toolCallId, entry) {
      const key = keyOf(runId, toolCallId);
      entries.delete(key);
      entries.set(key, entry);
      while (held() > capacity && entries.size > 1) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    get: (runId, toolCallId) => entries.get(keyOf(runId, toolCallId)),
    delete: (runId, toolCallId) => {
      entries.delete(keyOf(runId, toolCallId));
    },
  };
}

type ContentPart = { readonly type: string; readonly [key: string]: unknown };

function partsOf(message: ModelMessage): readonly ContentPart[] {
  return Array.isArray(message.content) ? (message.content as readonly ContentPart[]) : [];
}

/** The words that stand where a sent picture was, on every later request (CL-869). */
export function inspectOutputPlaceholder(name: string): string {
  return `[A picture of ${name} was shown to you earlier and removed to save space. You did see it. Inspect it again if you need its details.]`;
}

/** The file each successful `inspect_output` result in a tool message pictured. */
function picturedNamesOf(message: ModelMessage): readonly string[] {
  if (message.role !== 'tool') return [];
  return partsOf(message).flatMap((part) => {
    if (part.type !== 'tool-result' || part.toolName !== INSPECT_OUTPUT_TOOL_NAME) return [];
    const output = part.output as { type?: unknown; value?: { ok?: unknown; name?: unknown } };
    if (output?.type !== 'json' || output.value?.ok !== true) return [];
    return [typeof output.value.name === 'string' ? output.value.name : 'the file'];
  });
}

/** The app-authored message standing where one tool message's pictures were. */
function placeholderMessage(names: readonly string[]): ModelMessage {
  return {
    role: 'user',
    content: names.map((name) => ({ type: 'text' as const, text: inspectOutputPlaceholder(name) })),
  };
}

/** The `inspect_output` calls a tool message answers. */
function inspectCallsOf(message: ModelMessage): readonly string[] {
  if (message.role !== 'tool') return [];
  return partsOf(message).flatMap((part) =>
    part.type === 'tool-result' &&
    part.toolName === INSPECT_OUTPUT_TOOL_NAME &&
    typeof part.toolCallId === 'string'
      ? [part.toolCallId]
      : []
  );
}

/** Indexes of the assistant messages that follow an `inspect_output` result which is not last. */
function thoughtUnderPictures(messages: readonly ModelMessage[]): ReadonlySet<number> {
  const indexes = new Set<number>();
  messages.forEach((message, index) => {
    if (index === messages.length - 1 || inspectCallsOf(message).length === 0) return;
    const next = messages.findIndex((later, at) => at > index && later.role === 'assistant');
    if (next >= 0) indexes.add(next);
  });
  return indexes;
}

/** The app-authored message carrying one tool message's pictures. */
function imageMessage(entries: readonly ToolOutputImages[]): ModelMessage {
  return {
    role: 'user',
    content: entries.flatMap((entry) => [
      { type: 'text' as const, text: inspectOutputProvenance(entry.label) },
      ...entry.images.map((image) => ({
        type: 'file' as const,
        mediaType: image.mediaType,
        data: image.data,
      })),
    ]),
  };
}

/**
 * The request's messages with the latest `inspect_output` results followed by
 * their pictures. The input is not changed, and a call with no pictures held
 * (another tool, a restart, an evicted entry) adds nothing.
 *
 * Only a tool message that is the request's LAST message gets its pictures (the
 * step right after the call). Pictures of any earlier tool message are evicted
 * instead: they were sent on the step after their call and are never re-sent.
 * A fixed placeholder line stands where they were, and the assistant message
 * that followed them loses its reasoning.
 *
 * One exception keeps approvals safe: the SDK reads approval answers from the
 * LAST message only, so pictures are never added after a final tool message
 * that carries one; the model is told to look again if it cannot see them.
 */
export function withToolOutputImages(
  messages: readonly ModelMessage[],
  runId: string,
  store: Pick<ToolOutputImageStore, 'get' | 'delete'> | undefined
): ModelMessage[] {
  if (store === undefined) return [...messages];
  const stripped = thoughtUnderPictures(messages);
  return messages.flatMap((message, index) => {
    if (stripped.has(index)) return [...withoutReasoning([message])];
    if (message.role !== 'tool') return [message];
    const parts = partsOf(message);
    const calls = inspectCallsOf(message);
    if (index < messages.length - 1) {
      for (const toolCallId of calls) store.delete(runId, toolCallId);
      const names = picturedNamesOf(message);
      return names.length === 0 ? [message] : [message, placeholderMessage(names)];
    }
    const entries = calls.flatMap((toolCallId) => store.get(runId, toolCallId) ?? []);
    if (entries.length === 0) return [message];
    if (parts.some((part) => part.type === 'tool-approval-response')) return [message];
    return [message, imageMessage(entries)];
  });
}
