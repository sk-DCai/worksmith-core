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
// The store is memory only and bounded. After a restart the pictures are gone;
// the tool's text result says to look again, and an in-flight run simply sees
// no picture, never a wrong one.

import { inspectOutputProvenance } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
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
}

/**
 * Pictures kept across a run's steps: two full calls. Every later step resends
 * them (the provider caches the prefix), so this bounds both memory and tokens.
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
  };
}

type ContentPart = { readonly type: string; readonly [key: string]: unknown };

function partsOf(message: ModelMessage): readonly ContentPart[] {
  return Array.isArray(message.content) ? (message.content as readonly ContentPart[]) : [];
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
 * The request's messages with each `inspect_output` result followed by its
 * pictures. Pure: the input is not changed, and a call with no pictures held
 * (another tool, a restart, an evicted entry) adds nothing.
 *
 * One exception keeps approvals safe: the SDK reads approval answers from the
 * LAST message only, so pictures are never added after a final tool message
 * that carries one. They join the request from the next step on.
 */
export function withToolOutputImages(
  messages: readonly ModelMessage[],
  runId: string,
  store: Pick<ToolOutputImageStore, 'get'> | undefined
): ModelMessage[] {
  if (store === undefined) return [...messages];
  return messages.flatMap((message, index) => {
    if (message.role !== 'tool') return [message];
    const parts = partsOf(message);
    const entries = parts.flatMap((part) => {
      if (part.type !== 'tool-result' || part.toolName !== INSPECT_OUTPUT_TOOL_NAME) return [];
      const entry =
        typeof part.toolCallId === 'string' ? store.get(runId, part.toolCallId) : undefined;
      return entry === undefined ? [] : [entry];
    });
    if (entries.length === 0) return [message];
    const carriesApproval = parts.some((part) => part.type === 'tool-approval-response');
    if (index === messages.length - 1 && carriesApproval) return [message];
    return [message, imageMessage(entries)];
  });
}
