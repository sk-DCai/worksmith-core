import type { UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  initialRunLifecycleState,
  normalizeRunLifecycleChunk,
} from '../run-lifecycle-normalizer.js';

const chunk = (value: Record<string, unknown>) => value as unknown as UIMessageChunk;
const START = chunk({ type: 'start' });
const START_STEP = chunk({ type: 'start-step' });
const TEXT_START = chunk({ type: 'text-start', id: 't' });
const TEXT_DELTA = chunk({ type: 'text-delta', id: 't', delta: 'hi' });
const TEXT_END = chunk({ type: 'text-end', id: 't' });
const FINISH_STEP = chunk({ type: 'finish-step' });
const FINISH_STOP = chunk({ type: 'finish', finishReason: 'stop' });
const FINISH_TOOL_CALLS = chunk({ type: 'finish', finishReason: 'tool-calls' });
const ERROR = chunk({ type: 'error', errorText: 'The model stream did not complete.' });
const ABORT = chunk({ type: 'abort' });
const TOOL_OUTPUT = chunk({ type: 'tool-output-available', toolCallId: 'call-1', output: {} });

/** Feeds a raw sequence through one lifecycle state and returns what came out. */
function normalize(sequence: readonly UIMessageChunk[]): readonly UIMessageChunk[] {
  const state = initialRunLifecycleState();
  return sequence.flatMap((raw) => normalizeRunLifecycleChunk(raw, state));
}

describe('normalizeRunLifecycleChunk after a terminal chunk', () => {
  it('absorbs the trailing finish-step and finish the SDK emits after a terminal error', () => {
    expect(normalize([START, START_STEP, ERROR, FINISH_STEP, FINISH_STOP])).toEqual([
      START,
      START_STEP,
      ERROR,
    ]);
  });

  it('absorbs the same trailing closers after an abort', () => {
    expect(normalize([START, START_STEP, ABORT, FINISH_STEP, FINISH_STOP])).toEqual([
      START,
      START_STEP,
      ABORT,
    ]);
  });

  it('absorbs a second finish after a finish, and nothing else', () => {
    expect(normalize([START, START_STEP, FINISH_STEP, FINISH_STOP, FINISH_STOP])).toEqual([
      START,
      START_STEP,
      FINISH_STEP,
      FINISH_STOP,
    ]);
  });

  it.each([
    ['a text-delta', TEXT_DELTA],
    ['a second error', ERROR],
    ['a tool output', TOOL_OUTPUT],
  ])('lets %s through after the terminal, for the durable writer to refuse as before', (_, late) => {
    // The absorb is scoped to the SDK's own step closers. Anything else that
    // arrives after a terminal is still a broken stream, and the durable
    // lifecycle's refusal ("Chunk appears after terminal chunk") stays the
    // account of it — widening the absorb would hide a real defect.
    expect(normalize([START, START_STEP, ERROR, late])).toEqual([START, START_STEP, ERROR, late]);
  });

  it('leaves a normal single-step generation chunk for chunk', () => {
    const normal = [START, START_STEP, TEXT_START, TEXT_DELTA, TEXT_END, FINISH_STEP, FINISH_STOP];
    expect(normalize(normal)).toEqual(normal);
  });

  it('leaves a multi-step generation untouched but for the pre-existing tool-calls absorb', () => {
    const multi = [
      START,
      START_STEP,
      TOOL_OUTPUT,
      FINISH_STEP,
      FINISH_TOOL_CALLS,
      START_STEP,
      TEXT_START,
      TEXT_DELTA,
      TEXT_END,
      FINISH_STEP,
      FINISH_STOP,
    ];
    expect(normalize(multi)).toEqual(multi.filter((c) => c !== FINISH_TOOL_CALLS));
  });

  it('does not touch a finish-step before any terminal chunk', () => {
    expect(normalize([START, START_STEP, FINISH_STEP])).toEqual([START, START_STEP, FINISH_STEP]);
  });
});
