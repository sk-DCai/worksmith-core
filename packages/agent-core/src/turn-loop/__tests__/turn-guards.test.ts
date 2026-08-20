import { type ModelMessage, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { SPILL_MAX_INLINE_BYTES, utf8ByteLength } from '../../spill/policy.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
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

/** A step that keeps the agentic loop going: one tool call, resolved. */
function toolStep(text: string): ModelStepResult {
  return step({
    text,
    finishReason: 'tool-calls',
    toolCalls: [{ toolCallId: 'c1', toolName: 'noop', input: {} }],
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

  it('aborts the run when the model repeats the same reply step after step', async () => {
    const warnings = collectWarnings();

    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        logger: warnings.logger,
        modelStepRunner: runner([toolStep('checking that again')]),
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('repetition_detected');
    expect(warnings.entries).toContainEqual({
      message: 'turn guard tripped',
      context: expect.objectContaining({ errorCode: 'repeated_identical_responses' }),
    });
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
    expect((observed as { readonly stdout: string }).stdout).toContain(
      'The full result was saved to '
    );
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
