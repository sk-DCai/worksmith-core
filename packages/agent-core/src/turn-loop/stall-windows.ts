import type { UIMessageChunk } from 'ai';
import type { StallWindow } from './model-dispatch-error.js';

// The stall watchdog's silence windows (ai-sdk-model-step-runner.ts arms the
// timer; this module decides how long each silence may last).

/** Generous default: any live generation emits chunks far more often. */
export const DEFAULT_STALL_TIMEOUT_MS = 120_000;

/**
 * Pre-first-chunk default. Deliberately much larger than the between-chunk
 * window: nothing has been observed yet, so silence here is expected rather
 * than diagnostic, while a dead socket is still bounded instead of hanging the
 * run forever. 600 s is 2× the 277.7 s pre-first-chunk silence of a step that
 * still completed during a provider latency window on 2026-09-28 07:29–07:58
 * UTC (RT-1; run-2026-09-24/evidence/RT-1/).
 */
export const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 600_000;

/**
 * Open-tool-input default (STALL-FIX-1). Opus 5.5 on Bedrock Converse sends a
 * tool argument only once it is written, at about 205 characters a second, so
 * a 25,000-character file is silent for the whole 120 s between-chunk window
 * and was stopped as a stall (L6-2 sheet-t02, twice). 600 s covers about
 * 120,000 characters at that rate and still bounds a dead socket.
 */
export const DEFAULT_TOOL_INPUT_STALL_TIMEOUT_MS = 600_000;

interface StallWindowOptions {
  readonly stallTimeoutMs?: number;
  readonly firstChunkTimeoutMs?: number;
  readonly toolInputStallTimeoutMs?: number;
}

/**
 * Keeps the set of tool inputs the stream has opened and not completed. A step
 * boundary closes any the provider left open, so a later gap is judged on the
 * ordinary window.
 */
function trackOpenToolInput(open: Set<string>, chunk: UIMessageChunk): void {
  if (chunk.type === 'tool-input-start') open.add(chunk.toolCallId);
  else if (chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error')
    open.delete(chunk.toolCallId);
  else if (chunk.type === 'finish-step' || chunk.type === 'finish') open.clear();
}

/**
 * The window for one generation's next silence. Before any model content it is
 * the first-chunk window; while a tool input is open (STALL-FIX-1), the
 * open-input window, never shorter than the between-chunk one; otherwise the
 * between-chunk window. `observe` sees every raw chunk, in order.
 */
export function createStallWindows(options: StallWindowOptions) {
  const stall = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const firstChunk = options.firstChunkTimeoutMs ?? DEFAULT_FIRST_CHUNK_TIMEOUT_MS;
  const toolInput = Math.max(
    stall,
    options.toolInputStallTimeoutMs ?? DEFAULT_TOOL_INPUT_STALL_TIMEOUT_MS
  );
  // Tool inputs the provider has opened and not yet completed (by toolCallId).
  const openToolInputs = new Set<string>();
  const kind = (sawModelContent: boolean): StallWindow =>
    !sawModelContent ? 'first_chunk' : openToolInputs.size > 0 ? 'tool_input' : 'between_chunks';
  const ms: Record<StallWindow, number> = {
    first_chunk: firstChunk,
    tool_input: toolInput,
    between_chunks: stall,
  };
  return {
    observe: (chunk: UIMessageChunk) => trackOpenToolInput(openToolInputs, chunk),
    windowMs: (sawModelContent: boolean) => ms[kind(sawModelContent)],
    /** The window that applies now, by name, for the stall error to carry. */
    window: kind,
  };
}
