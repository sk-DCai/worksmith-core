import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ModelMessage, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { SPILL_MAX_INLINE_BYTES, utf8ByteLength } from '../../spill/policy.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import type { ProgressJudge, ProgressSummary, ProgressVerdict } from '../progress-judge.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepInput,
  ModelStepResult,
  ModelStepRunner,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  StepSnapshot,
} from '../types.js';

const MODEL_ID = 'test/model';
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;
/** A 70-character fragment: longer than the guard's 60-character repeat window. */
const LOOP_FRAGMENT = 'I will now carefully re-check that same thing one more time for you.\n';
/** A whole answer, repeated verbatim — long enough that repeating it is a loop. */
const STUCK_ANSWER =
  'I have re-checked the ledger and there is nothing further to change: the reservation, the settlement and the sweep all line up exactly as described above.';
/** The one-line preamble a healthy multi-file turn puts in front of every step. */
const STANDING_PREAMBLE =
  'Reading the next file in the list before I answer. Nothing surprising so far, so I will keep going through them one at a time.';

function assistantUi(id: string, text: string): UIMessage {
  return { id, role: 'assistant', parts: [{ type: 'text', text }] };
}

function step(input: {
  readonly text: string;
  readonly finishReason?: ModelStepResult['finishReason'];
  readonly toolCalls?: readonly unknown[];
  readonly toolResults?: readonly unknown[];
  readonly usage?: ModelStepResult['usage'];
}): ModelStepResult {
  const snapshot: StepSnapshot = {
    text: input.text,
    toolCalls: input.toolCalls ?? [],
    toolResults: input.toolResults ?? [],
  };
  return {
    uiMessages: [assistantUi(`asst-${input.text.slice(0, 8)}`, input.text)],
    responseMessages: [{ role: 'assistant', content: input.text }] as ModelMessage[],
    step: snapshot,
    finishReason: input.finishReason ?? 'stop',
    usage: input.usage ?? { inputTokens: 3, outputTokens: 2 },
  };
}

/**
 * A step that keeps the agentic loop going: one tool call, resolved.
 *
 * `input` is what the repetition guard reads as the step's WORK. It defaults to
 * the same call every time — the stuck shape — and a caller passing a different
 * one is a step that got somewhere.
 */
function toolStep(text: string, input: Record<string, unknown> = {}): ModelStepResult {
  return step({
    text,
    finishReason: 'tool-calls',
    toolCalls: [{ toolCallId: 'c1', toolName: 'noop', input }],
    toolResults: [{ toolCallId: 'c1', toolName: 'noop', output: 'ok' }],
  });
}

function runner(steps: readonly ModelStepResult[]): ModelStepRunner {
  let index = 0;
  return {
    async runModelStep(_input: ModelStepInput) {
      const next = steps[Math.min(index, steps.length - 1)];
      index += 1;
      if (!next) throw new Error('no step configured');
      return next;
    },
  };
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'hello',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
  };
}

function basePorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: runner([step({ text: 'done' })]),
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: createInMemoryTurnDurability(),
    toolLifecycle: createInMemoryToolLifecycle(),
    runtimeMetadata: { getRunId: () => 'run-1' },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok(NO_REDACTION_RECEIPT) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: createInMemoryCostMeter(),
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'test' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  };
}

function collectWarnings(): {
  readonly logger: RunAgentTurnPorts['logger'];
  readonly entries: Array<{ readonly message: string; readonly context?: unknown }>;
} {
  const entries: Array<{ readonly message: string; readonly context?: unknown }> = [];
  return {
    entries,
    logger: {
      info: () => {},
      warn: (message, context) => entries.push({ message, context }),
      error: () => {},
    },
  };
}

describe('W0b turn guards', () => {
  it('aborts the run when the model returns an empty reply the provider billed as zero output', async () => {
    const durability = createInMemoryTurnDurability();
    const warnings = collectWarnings();

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        logger: warnings.logger,
        modelStepRunner: runner([
          step({ text: '   \n ', usage: { inputTokens: 9, outputTokens: 0 } }),
        ]),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('empty_responses_exceeded');
      expect(result.error.message).toBe(
        'The model returned empty replies and the turn was stopped.'
      );
    }
    // The run shows the reason: the durable checkpoint carries the classified
    // kind, and the log carries the guard's own reason code.
    expect(durability.checkpoints.at(-1)?.terminalError?.kind).toBe('empty_responses_exceeded');
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'empty_responses', runId: 'run-1' }),
    });
  });

  it('leaves an empty reply alone when the provider reported no usage at all', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: runner([step({ text: '', usage: {} })]) })
    );

    expect(result.ok).toBe(true);
  });

  it('leaves an empty reply alone when the model generated output it did not surface', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner([step({ text: '', usage: { inputTokens: 9, outputTokens: 44 } })]),
      })
    );

    expect(result.ok).toBe(true);
  });

  it('aborts the run on a seeded repetition loop inside one reply', async () => {
    const durability = createInMemoryTurnDurability();
    const warnings = collectWarnings();

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        logger: warnings.logger,
        modelStepRunner: runner([step({ text: LOOP_FRAGMENT.repeat(40) })]),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('repetition_detected');
      expect(result.error.message).toBe('The model repeated itself and the turn was stopped.');
    }
    expect(durability.checkpoints.at(-1)?.terminalError?.kind).toBe('repetition_detected');
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'repetition_dominated_response' }),
    });
  });

  it('aborts the run when the model repeats the same answer over the same work', async () => {
    const warnings = collectWarnings();

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        logger: warnings.logger,
        modelStepRunner: runner([toolStep(STUCK_ANSWER)]),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('repetition_detected');
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'repeated_identical_responses' }),
    });
  });

  /*
   * The healthy turn the cross-step check used to kill (W0b review): an agent
   * working through a list of files behind one standing preamble. Same text
   * every step, different work every step — and the difference is what the old
   * TEXT-only comparison could not see.
   *
   * End to end rather than on the guard alone, because the fix has two halves
   * and only one of them lives in `guards/`: the other is `turn-guards.ts`
   * reading the step's tool calls and handing them over. A shim that stopped
   * doing so would leave the unit test green and this one red.
   */
  it('keeps going when the same preamble sits in front of different work', async () => {
    const warnings = collectWarnings();
    // A fresh file on every step for as long as the loop keeps asking — the
    // shared `runner` clamps to its last step, which would BE the stuck shape.
    let file = 0;
    const readingFiles: ModelStepRunner = {
      async runModelStep(_input: ModelStepInput) {
        file += 1;
        return toolStep(STANDING_PREAMBLE, { path: `file-${String(file)}.ts` });
      },
    };

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ logger: warnings.logger, modelStepRunner: readingFiles })
    );

    // The turn is not stopped by a guard. It ends on the step budget, which is
    // the loop's own business — what matters is the cause.
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('step_limit_exceeded');
    expect(warnings.entries).not.toContainEqual(
      expect.objectContaining({ message: 'turn guard tripped' })
    );
  });

  // The wiring proof: the spill policy must be LIVE on the production tool path,
  // not merely available to a host that remembers to pass it.
  it('bounds an oversized tool result on the tools the turn actually dispatches', async () => {
    const stdout = `HEAD-MARKER${'M'.repeat(SPILL_MAX_INLINE_BYTES * 2)}TAIL-MARK`;
    let observed: unknown;

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        toolRegistry: {
          buildTools: async () => ({
            'shell.run': tool({
              description: 'run',
              inputSchema: z.object({}),
              execute: () => ({ ok: true, stdout }),
            }),
          }),
        },
        modelStepRunner: {
          async runModelStep(input: ModelStepInput) {
            const definition = input.tools['shell.run'] as {
              execute: (toolInput: unknown, options: unknown) => Promise<unknown>;
            };
            observed = await definition.execute({}, { toolCallId: 'call-1' });
            return step({ text: 'done' });
          },
        },
      })
    );

    expect(result.ok).toBe(true);
    expect(utf8ByteLength(JSON.stringify(observed))).toBeLessThanOrEqual(SPILL_MAX_INLINE_BYTES);
    // No output directory is composed here, so the pointer says nothing was kept.
    expect((observed as { readonly stdout: string }).stdout).toContain(
      'The full output could not be saved.'
    );
  });

  it('writes the full output to the directory the host names for the run (L2-4)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'worksmith-tool-outputs-'));
    const stdout = `HEAD-MARKER${'M'.repeat(SPILL_MAX_INLINE_BYTES * 2)}TAIL-MARK`;
    const asked: unknown[] = [];
    let observed: unknown;
    try {
      const result = await runAgentTurn(
        { ...baseInput(), taskId: 'task-1' },
        basePorts({
          toolOutputs: {
            directoryFor: async (input) => {
              asked.push(input);
              return directory;
            },
          },
          toolRegistry: {
            buildTools: async () => ({
              'shell.run': tool({
                description: 'run',
                inputSchema: z.object({}),
                execute: () => ({ ok: true, stdout }),
              }),
            }),
          },
          modelStepRunner: {
            async runModelStep(input: ModelStepInput) {
              const definition = input.tools['shell.run'] as {
                execute: (toolInput: unknown, options: unknown) => Promise<unknown>;
              };
              observed = await definition.execute({}, { toolCallId: 'call-7' });
              return step({ text: 'done' });
            },
          },
        })
      );

      expect(result.ok).toBe(true);
      expect(asked).toEqual([{ agentId: 'agent-1', taskId: 'task-1', runId: 'run-1' }]);
      const path = join(directory, 'call-7.txt');
      expect((observed as { readonly stdout: string }).stdout).toContain(
        `The full output is saved at ${path}; read any part with fs.read`
      );
      expect(readFileSync(path, 'utf8')).toBe(stdout);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves an ordinary multi-step turn alone', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner([
          toolStep('reading the first file'),
          toolStep('now the second file'),
          step({ text: 'here is what I found' }),
        ]),
      })
    );

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.cancelled).toBe(false);
  });
});

/** JEV-DECIDE-1: the loop with a stub judge in place of Jev. */
describe('the progress judge in the turn loop', () => {
  function stubJudge(
    answer: (summary: ProgressSummary) => ProgressVerdict | Promise<ProgressVerdict>
  ) {
    const asked: string[] = [];
    const judge: ProgressJudge = {
      judge: async (summary) => {
        asked.push(`${summary.trigger}@${String(summary.step)}`);
        return answer(summary);
      },
    };
    return { judge, asked };
  }

  /** The same call, the same answer, every step: the stuck shape. */
  const stuckRunner = () => runner([toolStep('checking the file again')]);

  it('ends a stuck run at the repeated call when the judge is confident', async () => {
    const durability = createInMemoryTurnDurability();
    const warnings = collectWarnings();
    const { judge, asked } = stubJudge(() => 'stuck');

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        logger: warnings.logger,
        modelStepRunner: stuckRunner(),
      }),
      { maxSteps: 6, progressJudge: judge }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('no_progress_judged');
      expect(result.error.message).toBe(
        'The run stopped making progress and the turn was stopped.'
      );
    }
    expect(asked).toEqual(['repeated_call@3']);
    expect(durability.checkpoints.at(-1)?.terminalError?.kind).toBe('no_progress_judged');
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'judged_no_progress_at_repeated_call' }),
    });
  });

  it.each<[string, ProgressJudge | undefined]>([
    ['progressing', stubJudge(() => 'progressing').judge],
    ['unsure', stubJudge(() => 'unsure').judge],
    [
      'a throw',
      stubJudge(() => {
        throw new Error('judge down');
      }).judge,
    ],
    ['no judge', undefined],
  ])('keeps today’s behaviour when the answer is %s', async (_label, progressJudge) => {
    const durability = createInMemoryTurnDurability();

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ turnDurability: durability, modelStepRunner: stuckRunner() }),
      { maxSteps: 6, ...(progressJudge ? { progressJudge } : {}) }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('step_limit_exceeded');
    // Every step is committed exactly as the model runner produced it.
    expect(durability.checkpoints.at(-1)?.steps).toEqual(
      Array.from({ length: 6 }, () => toolStep('checking the file again').step)
    );
  });

  it('can end a run at the step limit, and only there, when the calls keep moving', async () => {
    const warnings = collectWarnings();
    const { judge, asked } = stubJudge((summary) =>
      summary.trigger === 'step_limit' ? 'stuck' : 'progressing'
    );
    const moving = Array.from({ length: 6 }, (_, index) =>
      toolStep(`reading part ${String(index)}`, { part: index })
    );

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ logger: warnings.logger, modelStepRunner: runner(moving) }),
      { maxSteps: 4, progressJudge: judge }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('no_progress_judged');
    expect(asked).toEqual(['step_limit@4']);
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'judged_no_progress_at_step_limit' }),
    });
  });

  it('never asks during an ordinary turn', async () => {
    const { judge, asked } = stubJudge(() => 'stuck');
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner([
          toolStep('reading the first file', { file: 1 }),
          toolStep('now the second file', { file: 2 }),
          step({ text: 'here is what I found' }),
        ]),
      }),
      { progressJudge: judge }
    );

    expect(result.ok).toBe(true);
    expect(asked).toEqual([]);
  });
});
