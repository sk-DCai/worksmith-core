// RUN-END-1: the loop closes an open message only before a step that ends the
// turn with an error, and only the one the completed attempt left open.
// RUN-END-2: the seal takes that error (not the checkpoint), and a refused seal
// is its own refusal. The through-the-runner rows are
// in guard-stop-through-runner.test.ts; this pins the edges they cannot reach.

import type { UIMessageChunk } from 'ai';
import { describe, expect, it } from 'vitest';
import { createOpenMessageSeal } from '../open-message-seal.js';
import { safeTurnError } from '../safe-errors.js';
import type { TurnDurabilityPort } from '../types.js';

type Write = Parameters<NonNullable<TurnDurabilityPort['writeChunk']>>[0];

function recordingDurability() {
  const written: Write[] = [];
  const durability = {
    writeChunk: async (write: Write) => {
      written.push(write);
    },
  };
  return { durability, written };
}

const failed = safeTurnError('repetition_detected');
const continuing = undefined;
const silent = { error: () => {} };
const chunk = (type: 'finish-step' | 'finish'): UIMessageChunk =>
  type === 'finish' ? { type, finishReason: 'stop' } : { type };
const write = (attemptId: string, type: 'finish-step' | 'finish'): Write => ({
  runId: 'run-1',
  generation: 2,
  attemptId,
  chunk: chunk(type),
});

describe('open message seal', () => {
  it('closes the completed attempt’s open message with finish(error), once', async () => {
    const { durability, written } = recordingDurability();
    const seal = createOpenMessageSeal(durability, silent);
    await seal.write(write('attempt-1', 'finish-step'));
    await seal.closeOnError({ attemptId: 'attempt-1' }, failed);
    await seal.closeOnError({ attemptId: 'attempt-1' }, failed);
    expect(written.slice(1)).toEqual([
      { ...write('attempt-1', 'finish-step'), chunk: { type: 'finish', finishReason: 'error' } },
    ]);
  });

  it('leaves a continuing step, a closed message and another attempt’s chunks alone', async () => {
    const { durability, written } = recordingDurability();
    const seal = createOpenMessageSeal(durability, silent);
    // Nothing written yet: no message was opened.
    await seal.closeOnError({ attemptId: 'attempt-1' }, failed);
    await seal.write(write('attempt-1', 'finish-step'));
    await seal.closeOnError({ attemptId: 'attempt-1' }, continuing);
    await seal.closeOnError({ attemptId: 'attempt-2' }, failed);
    await seal.write(write('attempt-2', 'finish'));
    await seal.closeOnError({ attemptId: 'attempt-2' }, failed);
    expect(written.map(({ chunk: { type } }) => type)).toEqual(['finish-step', 'finish']);
  });
  it('reports a refused seal as its own refusal, ending the turn uncertain', async () => {
    const logged: string[] = [];
    const seal = createOpenMessageSeal(
      {
        writeChunk: async (write: Write) => {
          if (write.chunk.type === 'finish') throw new Error('durable stream refused the chunk');
        },
      },
      { error: (message) => logged.push(message) }
    );
    await seal.write(write('attempt-1', 'finish-step'));
    expect(await seal.closeOnError({ attemptId: 'attempt-1' }, failed)).toMatchObject({
      ok: false,
      error: { kind: 'model_outcome_unknown' },
    });
    expect(logged).toEqual(['message seal was refused']);
  });
});
