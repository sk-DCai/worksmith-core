/**
 * The step runner's adapter onto the repeated-call policy (RG-1).
 *
 * `guards/repetition.ts` decides which call is the same call again; this reads
 * the calls and results out of the request and adds the note to the model's copy
 * of each such result. The request is rebuilt from the run's messages on every
 * step, so the notes are too: the same calls get the same notes every time (a
 * stable prompt prefix, and the same answer after a restart), and nothing is ever
 * written back to a checkpoint, a message or the transcript.
 */

import type { ModelMessage, ToolResultPart } from 'ai';
import { REPEATED_CALL_NOTE, RepeatedCallTracker } from '../guards/repetition.js';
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

/** The result with the note after it, in a shape every provider accepts. */
function withNote(output: ToolResultOutput): ToolResultOutput {
  const note = `\n\n${REPEATED_CALL_NOTE}`;
  switch (output.type) {
    case 'text':
    case 'error-text':
      return { ...output, value: `${output.value}${note}` };
    case 'json':
      return { type: 'text', value: `${JSON.stringify(output.value)}${note}` };
    case 'error-json':
      return { type: 'error-text', value: `${JSON.stringify(output.value)}${note}` };
    case 'content':
      return { ...output, value: [...output.value, { type: 'text', text: REPEATED_CALL_NOTE }] };
    default:
      return output;
  }
}

/**
 * The request's messages with {@link REPEATED_CALL_NOTE} on every result that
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
      return { ...part, output: withNote(part.output) };
    });
    return noted ? { ...message, content } : message;
  });
}
