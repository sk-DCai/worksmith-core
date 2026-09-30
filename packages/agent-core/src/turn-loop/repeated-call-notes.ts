/**
 * The step runner's adapter onto the repeated-call policy (RG-1).
 *
 * `guards/repetition.ts` decides which call is the same call again; this reads
 * the calls and results out of the request and adds the note to the model's copy
 * of each such result. The request is rebuilt from the run's messages on every
 * step, so the notes are too: the same calls get the same notes every time (a
 * stable prompt prefix, and the same answer after a restart), and nothing is ever
 * written back to a checkpoint, a message or the transcript.
 *
 * A repeated `inspect_output` gets its own note ({@link REPEATED_LOOK_NOTE});
 * every other tool keeps {@link REPEATED_CALL_NOTE}. A JSON object result stays
 * JSON, with the note as one more field, so what reads the result's fields
 * (the picture placeholder reads `ok` and `name`) still finds them (INSPECT-IMG-1).
 */

import type { ModelMessage, ToolResultPart } from 'ai';
import {
  REPEATED_CALL_NOTE,
  REPEATED_LOOK_NOTE,
  RepeatedCallTracker,
} from '../guards/repetition.js';
import { INSPECT_OUTPUT_TOOL_NAME } from '../tools/inspect/tool-output-images.js';
import { canonicalStringify } from './canonical-hash.js';

type ToolResultOutput = ToolResultPart['output'];

/** Canonical JSON of a model value, or null when it has none (and so cannot be compared). */
function normalised(value: unknown): string | null {
  try {
    return canonicalStringify(value);
  } catch {
    return null;
  }
}

/** The note for a repeat of this tool: a look, or any other call. */
const noteFor = (toolName: string) =>
  toolName === INSPECT_OUTPUT_TOOL_NAME ? REPEATED_LOOK_NOTE : REPEATED_CALL_NOTE;

type JsonObject = { readonly [key: string]: unknown };
const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The result with the note after it, in a shape every provider accepts. A JSON
 * object keeps its type and fields and gains `repeatedCallNote`; any other JSON
 * value becomes text with the note after it.
 */
function withNote(output: ToolResultOutput, note: string): ToolResultOutput {
  const after = `\n\n${note}`;
  switch (output.type) {
    case 'text':
    case 'error-text':
      return { ...output, value: `${output.value}${after}` };
    case 'json':
      return isJsonObject(output.value)
        ? { ...output, value: { ...output.value, repeatedCallNote: note } }
        : { type: 'text', value: `${JSON.stringify(output.value)}${after}` };
    case 'error-json':
      return isJsonObject(output.value)
        ? { ...output, value: { ...output.value, repeatedCallNote: note } }
        : { type: 'error-text', value: `${JSON.stringify(output.value)}${after}` };
    case 'content':
      return { ...output, value: [...output.value, { type: 'text', text: note }] };
    default:
      return output;
  }
}

/**
 * The request's messages with a repeat note on every result that
 * repeats an identical earlier call ({@link RepeatedCallTracker}). The input is
 * not changed; a request with no such call comes back equal to it.
 */
export function withRepeatedCallNotes(messages: readonly ModelMessage[]): ModelMessage[] {
  const tracker = new RepeatedCallTracker();
  const inputs = new Map<string, string>();
  return messages.map((message) => {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type !== 'tool-call') continue;
        const input = normalised(part.input);
        if (input !== null) inputs.set(part.toolCallId, input);
      }
      return message;
    }
    if (message.role !== 'tool') return message;
    let noted = false;
    const content = message.content.map((part) => {
      // A denial is not a result the call produced, so it never counts.
      if (part.type !== 'tool-result' || part.output.type === 'execution-denied') return part;
      const input = inputs.get(part.toolCallId);
      const result = normalised(part.output);
      if (input === undefined || result === null) return part;
      if (!tracker.observe({ toolName: part.toolName, input, result })) return part;
      noted = true;
      return { ...part, output: withNote(part.output, noteFor(part.toolName)) };
    });
    return noted ? { ...message, content } : message;
  });
}
