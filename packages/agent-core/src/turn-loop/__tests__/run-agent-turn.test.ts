import { runtimeIdSchema, uiMessageChunkSchema } from '@worksmith/protocol';
import { type ModelMessage, type ToolSet, tool, type UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { err, ok } from '../../shared/result.js';
import { canonicalHash, canonicalSha256Hex } from '../canonical-hash.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError, ModelStreamStallError } from '../model-dispatch-error.js';
import { DEFAULT_MAX_OUTPUT_TOKENS, resolveMaxOutputTokens } from '../model-output-limits.js';
import { ModelUsageFragmentLimitError } from '../model-usage-observation.js';
import { runAgentTurn } from '../run-agent-turn.js';
import { SUSPENDED_TOOL_REFUSAL } from '../suspension-refusal.js';
import { toolOperationId } from '../tool-operation-identity.js';
import type {
  Cancellation,
  ModelStepInput,
  ModelStepResult,
  ModelStepRunner,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  StepSnapshot,
} from '../types.js';

const MODEL_ID = 'test/model';
// A durable-write receipt reporting that this write masked nothing.
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;

const APPROVAL_ID = 'A'.repeat(40);
const USER_MESSAGE: ModelMessage = { role: 'user', content: 'hello' };
const ASSISTANT_UI = (id: string, text: string): UIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
});

function stepResult(
  input: {
    readonly finishReason?: ModelStepResult['finishReason'];
    readonly toolCalls?: readonly unknown[];
    readonly toolResults?: readonly unknown[];
    readonly text?: string;
    readonly responseMessages?: readonly ModelMessage[];
    readonly usage?: ModelStepResult['usage'];
  } = {}
): ModelStepResult {
  const text = input.text ?? 'done';
  const step: StepSnapshot = {
    text,
    toolCalls: input.toolCalls ?? [],
    toolResults: input.toolResults ?? [],
  };
  return {
    uiMessages: [ASSISTANT_UI(`asst-${text}`, text)],
    responseMessages:
      input.responseMessages ?? ([{ role: 'assistant', content: text }] as ModelMessage[]),
    step,
    finishReason: input.finishReason ?? 'stop',
    usage: input.usage ?? { inputTokens: 3, outputTokens: 2 },
  };
}

function runner(
  implementation: (input: ModelStepInput) => ModelStepResult | Promise<ModelStepResult>
): ModelStepRunner & { readonly calls: ModelStepInput[] } {
  const calls: ModelStepInput[] = [];
  return {
    calls,
    async runModelStep(input) {
      calls.push(input);
      return implementation(input);
    },
  };
}

function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'hello',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
    ...overrides,
  };
}

function basePorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: {
      writeMessageTimeline: async () => ok(undefined),
    },
    modelStepRunner: runner(() => stepResult()),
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

async function executeTool(
  tools: ToolSet,
  name: string,
  input: unknown,
  toolCallId: string,
  abortSignal?: AbortSignal
) {
  const definition = tools[name] as {
    execute?: (
      input: unknown,
      options: { toolCallId: string; abortSignal?: AbortSignal }
    ) => unknown;
  };
  if (!definition.execute) throw new Error(`tool ${name} is not executable`);
  return definition.execute(input, { toolCallId, abortSignal });
}

describe('runAgentTurn resumable coordinator', () => {
  it('stops a branded fragment-limit refusal after one local attempt without retry or backoff', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => {
      throw new ModelUsageFragmentLimitError(33);
    });
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      const result = await runAgentTurn(
        baseInput(),
        basePorts({ modelStepRunner: model, turnDurability: durability })
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: 'model_usage_fragment_limit',
          message: expect.stringContaining('32'),
          fragmentLimit: { limit: 32, instructionCount: 32, toolCount: 1, totalCount: 33 },
        },
      });
      expect(model.calls).toHaveLength(1);
      expect(durability.attempts).toMatchObject([
        { status: 'interrupted', certainty: 'pre_acceptance', billing: { status: 'none' } },
      ]);
      expect(durability.resets).toEqual([]);
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not trust a provider exception imitating the fragment-limit name and diagnostics', async () => {
    const model = runner(() => {
      throw Object.assign(new Error('untrusted fragment details'), {
        name: 'ModelUsageFragmentLimitError',
        diagnostics: { limit: 999, instructionCount: 998, toolCount: 1, totalCount: 999 },
      });
    });
    const result = await runAgentTurn(baseInput(), basePorts({ modelStepRunner: model }));
    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'model_outcome_unknown',
        message: 'The model result could not be confirmed.',
      },
    });
    expect(model.calls).toHaveLength(1);
  });

  it('runs one generation at a time and checkpoints the immutable provider input', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => stepResult());
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok && result.value.cancelled).toBe(false);
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.provider).toEqual({
      providerId: 'openai',
      modelId: MODEL_ID,
      keyReference: 'keychain:provider:test',
      options: {},
    });
    expect(durability.checkpoints[0]).toMatchObject({ stepIndex: 0, activeTools: [] });
    expect(durability.checkpoints[0]).toMatchObject({
      provider: { providerId: 'openai', modelId: MODEL_ID, keyReference: 'keychain:provider:test' },
      instructions: expect.any(String),
      runtimeContext: { agentId: 'agent-1', conversationId: 'conv-1' },
      toolDefinitionHash: expect.stringMatching(/^sha256:/u),
      // 'test/model' is not in the curated catalog, so the conservative
      // unknown-model fallback applies rather than a frontier ceiling.
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      maxSteps: 150,
    });
    expect(durability.checkpoints[0]?.inputHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(Object.isFrozen(durability.checkpoints[0]?.messages)).toBe(true);
    expect(durability.attempts[0]?.dispatchStage).toBe('dispatched');
  });

  it('accepts only a protocol-valid provider descriptor at the dispatch boundary', async () => {
    const model = runner(() => stepResult());
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        providerDescriptor: {
          describe: async ({ modelId }) => ({
            providerId: 'openai',
            modelId,
            keyReference: 'keychain:provider:test',
            options: { reasoningEffort: 'high', parallelToolCalls: true },
          }),
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(model.calls[0]?.provider.options).toEqual({
      reasoningEffort: 'high',
      parallelToolCalls: true,
    });
  });

  it.each([
    ['headers', { options: { headers: { authorization: 'Bearer secret' } } }],
    ['baseURL', { options: { baseURL: 'https://attacker.example' } }],
    ['api key option', { options: { apiKey: 'sk-secret-value' } }],
    ['arbitrary option', { options: { arbitrary: 'value' } }],
    ['raw key reference', { keyReference: 'sk-secret-value' }],
  ])('rejects provider descriptors containing %s', async (_label, descriptorOverride) => {
    const model = runner(() => stepResult());
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        providerDescriptor: {
          describe: async ({ modelId }) => ({
            providerId: 'openai',
            modelId,
            keyReference: 'keychain:provider:test',
            options: {},
            ...descriptorOverride,
          }),
        },
      })
    );
    expect(result).toEqual({
      ok: false,
      error: { kind: 'validation', message: 'The request was invalid.' },
    });
    expect(model.calls).toHaveLength(0);
  });

  it('resumes from the next checkpoint without rerunning a completed model step or tool', async () => {
    const durability = createInMemoryTurnDurability();
    const lifecycle = createInMemoryToolLifecycle();
    let effects = 0;
    const toolRegistry = {
      buildTools: async () => ({
        mutate: tool({
          description: 'mutate',
          inputSchema: z.object({}).strict(),
          execute: async () => ({ count: ++effects }),
        }),
      }),
    };
    let firstCalls = 0;
    const firstRunner = runner(async (input) => {
      firstCalls += 1;
      if (input.stepIndex === 0) {
        const output = await executeTool(input.tools, 'mutate', {}, 'call-1');
        return stepResult({
          finishReason: 'tool-calls',
          toolCalls: [{ toolCallId: 'call-1', toolName: 'mutate' }],
          toolResults: [{ toolCallId: 'call-1', output }],
          responseMessages: [
            {
              role: 'assistant',
              content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'mutate', input: {} }],
            },
            {
              role: 'tool',
              content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'mutate', output }],
            },
          ] as ModelMessage[],
        });
      }
      throw new ModelDispatchError('pre_acceptance', 'worker interrupted before provider accept');
    });
    const first = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: firstRunner,
        turnDurability: durability,
        toolLifecycle: lifecycle,
        toolRegistry,
        promptBuilder: {
          build: () => 'frozen instructions',
          buildWithFragments: () => ({
            instructions: 'frozen instructions',
            fragments: [{ name: 'rules', text: 'frozen instructions' }],
          }),
        },
      }),
      { maxModelAttempts: 1, maxOutputTokens: 111 }
    );
    expect(first.ok).toBe(false);
    expect(effects).toBe(1);
    expect(durability.checkpoints.at(-1)?.stepIndex).toBe(1);
    expect(durability.attempts[0]).toMatchObject({
      status: 'completed',
      billing: { status: 'reported' },
      result: { finishReason: 'tool-calls' },
    });

    const frozenFragments = [{ name: 'rules', hash: await canonicalHash('frozen instructions') }];
    expect(durability.checkpoints.at(-1)?.instructionFragments).toEqual(frozenFragments);
    const resumed = runner((input) => {
      expect(input.stepIndex).toBe(1);
      expect(input.maxOutputTokens).toBe(111);
      expect(input.instructions).toBe('frozen instructions');
      expect(input.instructionFragments).toEqual(frozenFragments);
      return stepResult({ text: 'resumed' });
    });
    const second = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: resumed,
        turnDurability: durability,
        toolLifecycle: lifecycle,
        toolRegistry,
        promptBuilder: { build: () => 'new preparation must not replace checkpoint provenance' },
      }),
      { maxOutputTokens: 999 }
    );
    expect(second.ok).toBe(true);
    expect(firstCalls).toBe(2);
    expect(resumed.calls).toHaveLength(1);
    expect(durability.checkpoints.at(-1)?.instructionFragments).toEqual(frozenFragments);
    expect(effects).toBe(1);
    expect(durability.resets).toEqual([
      { runId: 'run-1', generation: 1, reason: 'interrupted_generation' },
    ]);
    expect(durability.attempts[1]?.resetGeneration).toBe(1);
  });

  it('records failed and retried provider attempts under distinct usage IDs', async () => {
    const durability = createInMemoryTurnDurability();
    const cost = createInMemoryCostMeter();
    let calls = 0;
    const model = runner(() => {
      calls += 1;
      if (calls === 1) throw new ModelDispatchError('pre_acceptance', 'connection dropped');
      return stepResult({ usage: { inputTokens: 9, outputTokens: 4 } });
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        turnDurability: durability,
        costMeter: cost,
      })
    );
    expect(result.ok).toBe(true);
    expect(durability.attempts.map((item) => item.status)).toEqual(['interrupted', 'completed']);
    expect(cost.records).toHaveLength(2);
    expect(new Set(cost.records.map((record) => record.usageEventId)).size).toBe(2);
    expect(cost.records.map((record) => record.billingStatus)).toEqual(['none', 'reported']);
  });

  it('does not retry an untyped provider failure with unknown dispatch outcome', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => {
      throw new Error('socket closed after write with secret provider detail');
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(model.calls).toHaveLength(1);
    expect(durability.attempts[0]?.reason).toBe('model generation interrupted');
    expect(JSON.stringify(durability.attempts)).not.toContain('secret provider detail');
  });

  it('terminalizes a live stream stall without marking the attempt retry-safe', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => {
      throw new ModelStreamStallError(120_000);
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    expect(model.calls).toHaveLength(1);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      certainty: 'unknown',
      billing: { status: 'unknown_after_interrupt' },
    });

    // If the process dies before the coordinator persists the failed run, the
    // interrupted provider request remains outcome-unknown and cannot redispatch.
    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('model_outcome_unknown');
    expect(shouldNotRun.calls).toHaveLength(0);
  });

  it('does not retry a provider-reported accepted failure', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => {
      throw new ModelDispatchError('accepted', 'request accepted but response unavailable');
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(model.calls).toHaveLength(1);

    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('model_outcome_unknown');
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.resets).toEqual([]);
    expect(durability.attempts[0]?.resetGeneration).toBeUndefined();
  });

  it('fails outcome-unknown on atomic commit failure and recovery never redispatches it', async () => {
    const durability = createInMemoryTurnDurability();
    const failedCommit = {
      ...durability,
      commitModelAttempt: async () => {
        throw new Error('transaction rolled back');
      },
    };
    const firstModel = runner(() => stepResult({ text: 'accepted output' }));
    const first = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: firstModel,
        turnDurability: failedCommit,
      })
    );
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.error.kind).toBe('model_outcome_unknown');

    const shouldNotRun = runner(() => stepResult());
    const recovered = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: shouldNotRun,
        turnDurability: durability,
      })
    );
    expect(recovered.ok).toBe(false);
    if (!recovered.ok) expect(recovered.error.kind).toBe('model_outcome_unknown');
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.attempts[0]?.billing).toEqual({ status: 'unknown_after_interrupt' });
  });

  it('does not reset or redispatch a crashed generation after the dispatch marker', async () => {
    const durability = createInMemoryTurnDurability();
    await durability.saveInitialCheckpoint({
      runId: 'run-1',
      inputMessageId: 'input-1',
      revision: 0,
      generation: 0,
      stepIndex: 0,
      inputHash: 'seed',
      provider: {
        providerId: 'openai',
        modelId: MODEL_ID,
        keyReference: 'keychain:provider:test',
        options: {},
      },
      instructions: 'seed',
      runtimeContext: { agentId: 'agent-1', userId: 'agent-1', conversationId: 'conv-1' },
      toolDefinitionHash: 'seed-tools',
      maxOutputTokens: 2_048,
      maxSteps: 50,
      messages: [USER_MESSAGE],
      activeTools: [],
      steps: [],
      uiMessages: [],
    });
    const attempt = await durability.beginModelAttempt({
      runId: 'run-1',
      generation: 0,
      stepIndex: 0,
      inputHash: 'seed',
    });
    await durability.recordModelDispatch(attempt.attemptId, {
      stage: 'dispatched',
      certainty: 'unknown',
    });
    const model = runner(() => stepResult());
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        turnDurability: durability,
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(model.calls).toHaveLength(0);
    expect(durability.resets).toEqual([]);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      dispatchStage: 'dispatched',
      certainty: 'unknown',
      billing: { status: 'unknown_after_interrupt' },
    });
    expect(durability.attempts[0]?.resetGeneration).toBeUndefined();
  });

  it('does not call the provider when the durable dispatch marker fails', async () => {
    const durability = createInMemoryTurnDurability();
    const failedMarker = {
      ...durability,
      recordModelDispatch: async (attemptId: string) => {
        expect(durability.checkpoints).toHaveLength(1);
        expect(durability.attempts).toHaveLength(1);
        expect(durability.attempts[0]).toMatchObject({
          attemptId,
          status: 'running',
          dispatchStage: 'prepared',
        });
        throw new Error('dispatch marker unavailable');
      },
    };
    const model = runner(() => stepResult());
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: failedMarker }),
      { maxModelAttempts: 1 }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    expect(model.calls).toHaveLength(0);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      dispatchStage: 'prepared',
      certainty: 'pre_acceptance',
      billing: { status: 'none' },
    });
  });

  it('checks cancellation before dispatch', async () => {
    const model = runner(() => stepResult());
    const cancellation: Cancellation = {
      abortSignal: new AbortController().signal,
      isCancelled: async () => true,
      getReason: async () => 'stop',
    };
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, cancellation })
    );
    expect(result).toEqual({ ok: true, value: { cancelled: true, reason: 'stop' } });
    expect(model.calls).toHaveLength(0);
  });

  it('observes cancellation during a model call', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const cancellation: Cancellation = {
      abortSignal: controller.signal,
      isCancelled: async () => cancelled,
      getReason: async () => 'user stopped',
    };
    const model = runner(async (input) => {
      await new Promise<void>((_resolve, reject) => {
        input.abortSignal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
        cancelled = true;
        controller.abort();
      });
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, cancellation })
    );
    expect(result).toEqual({ ok: true, value: { cancelled: true, reason: 'user stopped' } });
  });

  it('observes cancellation during a tool call through the shared abort signal', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const cancellation: Cancellation = {
      abortSignal: controller.signal,
      isCancelled: async () => cancelled,
      getReason: async () => 'tool stopped',
    };
    const toolRegistry = {
      buildTools: async () => ({
        wait: tool({
          description: 'wait',
          inputSchema: z.object({}).strict(),
          execute: async (_input, options) =>
            new Promise((_resolve, reject) => {
              options.abortSignal?.addEventListener(
                'abort',
                () => reject(new Error('aborted tool')),
                { once: true }
              );
              cancelled = true;
              controller.abort();
            }),
        }),
      }),
    };
    const model = runner(async (input) => {
      await executeTool(input.tools, 'wait', {}, 'wait-1', input.abortSignal);
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, cancellation, toolRegistry })
    );
    expect(result).toEqual({ ok: true, value: { cancelled: true, reason: 'tool stopped' } });
  });

  it('suspends an ambiguous external effect and does not retry it', async () => {
    const lifecycle = createInMemoryToolLifecycle();
    lifecycle.markAmbiguous(
      await toolOperationId({
        runId: 'run-1',
        toolCallId: 'external-1',
        toolName: 'send',
        inputHash: await canonicalSha256Hex({}),
      })
    );
    const effect = vi.fn(async () => 'sent');
    const toolRegistry = {
      buildTools: async () => ({
        send: tool({ description: 'send', inputSchema: z.object({}).strict(), execute: effect }),
      }),
    };
    const model = runner(async (input) => {
      await executeTool(input.tools, 'send', {}, 'external-1');
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        toolLifecycle: lifecycle,
        toolRegistry,
      })
    );
    expect(result.ok && !result.value.cancelled && result.value.suspended).toBe(true);
    if (result.ok && !result.value.cancelled && result.value.suspended) {
      expect(result.value.suspension.kind).toBe('ambiguous_effect');
    }
    expect(model.calls).toHaveLength(1);
    expect(effect).not.toHaveBeenCalled();
  });

  it('does not retry a provider step when a mandatory lifecycle hook fails closed', async () => {
    let effects = 0;
    const toolRegistry = {
      buildTools: async () => ({
        write: tool({
          description: 'write',
          inputSchema: z.object({}),
          execute: async () => ++effects,
        }),
      }),
    };
    const model = runner(async (input) => {
      await executeTool(input.tools, 'write', {}, 'write-1');
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        toolRegistry,
        toolLifecycle: {
          beforeExecute: async () => ({ kind: 'execute' }),
          afterExecute: async () => {
            throw new Error('footprint unavailable');
          },
          onError: async () => 'failed',
        },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('tool_lifecycle_failed');
    expect(model.calls).toHaveLength(1);
    expect(effects).toBe(1);
  });

  it('does not redispatch an accepted model generation after effect ownership ends', async () => {
    const durability = createInMemoryTurnDurability();
    const effect = vi.fn(async () => 'must not execute');
    const toolRegistry = {
      buildTools: async () => ({
        write: tool({
          description: 'write',
          inputSchema: z.object({}),
          execute: effect,
        }),
      }),
    };
    const model = runner(async (input) => {
      await executeTool(input.tools, 'write', {}, 'duplicate-write-1');
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        turnDurability: durability,
        toolRegistry,
        toolLifecycle: {
          beforeExecute: async () => ({
            kind: 'interrupted',
            reason: 'runtime_cancelled_while_waiting',
          }),
          afterExecute: async () => undefined,
          onError: async () => 'failed',
        },
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(model.calls).toHaveLength(1);
    expect(effect).not.toHaveBeenCalled();
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      certainty: 'accepted',
      reason: 'tool delivery ownership ended before effect execution',
    });
    expect(durability.resets).toEqual([]);
  });

  it('fails loudly when context compaction violates the subsequence contract', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        assembleContextHooks: {
          offloadHistory: async () => ({
            retainedMessages: [{ role: 'user', content: 'fabricated' }],
            offloadedPath: '/tmp/history.json',
            offloadedMessageCount: 0,
            offloadedByteCount: 0,
          }),
        },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
  });

  it('does not rerun a completed terminal generation when finalization resumes', async () => {
    const durability = createInMemoryTurnDurability();
    const first = runner(() => stepResult({ text: 'terminal' }));
    await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: first, turnDurability: durability })
    );
    const shouldNotRun = runner(() => {
      throw new Error('terminal step reran');
    });
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: shouldNotRun,
        turnDurability: durability,
        history: {
          loadHistory: async () => {
            throw new Error('mutable history must not load');
          },
          loadInboundAttachments: async () => {
            throw new Error('attachments must not load');
          },
        },
        toolRegistry: {
          buildTools: async () => {
            throw new Error('tools must not rebuild');
          },
        },
        providerDescriptor: {
          describe: async () => {
            throw new Error('provider must not rebuild');
          },
        },
      })
    );
    expect(resumed.ok).toBe(true);
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.checkpoints.at(-1)?.terminalFinishReason).toBe('stop');
  });

  // RESUME-TOOLS-1: the fingerprint hashes execute source, so an app update
  // moves it. A resume whose calls are all settled carries on with this
  // process's tools; one that would replay an open call ends in plain words.
  // The fingerprint hashes execute SOURCE, so each version is its own function.
  const LOOKUP_V1 = async () => 'A';
  const LOOKUP_V2 = async () => 'B';
  function lookupTools(execute: () => Promise<string>, name = 'lookup') {
    return {
      buildTools: async () => ({
        [name]: tool({ description: 'lookup', inputSchema: z.object({}), execute }),
      }),
    };
  }

  /** One settled `lookup` step, then a stop before the next step is accepted. */
  async function checkpointAfterSettledLookup() {
    const durability = createInMemoryTurnDurability();
    const firstModel = runner((input) => {
      if (input.stepIndex === 0) {
        return stepResult({
          finishReason: 'tool-calls',
          toolCalls: [{ toolCallId: 'call-1', toolName: 'lookup' }],
          toolResults: [{ toolCallId: 'call-1', output: 'A' }],
          responseMessages: [
            {
              role: 'assistant',
              content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: {} }],
            },
            {
              role: 'tool',
              content: [
                {
                  type: 'tool-result',
                  toolCallId: 'call-1',
                  toolName: 'lookup',
                  output: { type: 'text', value: 'A' },
                },
              ],
            },
          ] as ModelMessage[],
        });
      }
      throw new ModelDispatchError(
        'pre_acceptance',
        'stop after stable step checkpoint before provider accept'
      );
    });
    await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        toolRegistry: lookupTools(LOOKUP_V1),
        modelStepRunner: firstModel,
      })
    );
    return durability;
  }

  function recordingLogger() {
    const lines: { level: string; message: string; context?: unknown }[] = [];
    const record = (level: string) => (message: string, context?: unknown) => {
      lines.push({ level, message, context });
    };
    return {
      lines,
      logger: { info: record('info'), warn: record('warn'), error: record('error') },
    };
  }

  it('continues a resume on the rebuilt tools when every call in the checkpoint is settled', async () => {
    const durability = await checkpointAfterSettledLookup();
    const writtenHash = durability.checkpoints.at(-1)?.toolDefinitionHash;
    const { lines, logger } = recordingLogger();
    const resumedModel = runner(() => stepResult({ text: 'finished' }));
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        modelStepRunner: resumedModel,
        toolRegistry: lookupTools(LOOKUP_V2),
        logger,
      })
    );
    expect(resumed.ok).toBe(true);
    expect(resumedModel.calls).toHaveLength(1);
    // The step ran on THIS process's definition, not the one the checkpoint named.
    const offered = resumedModel.calls[0]?.tools ?? {};
    expect(await executeTool(offered, 'lookup', {}, 'probe-call')).toBe('B');
    const committed = durability.checkpoints.at(-1);
    expect(committed?.terminalFinishReason).toBe('stop');
    expect(committed?.toolDefinitionHash).not.toBe(writtenHash);
    const adopted = lines.find((line) => line.message === 'resumed with rebuilt tools');
    expect(adopted?.level).toBe('info');
    expect(adopted?.context).toEqual({
      runId: 'run-1',
      fromHash: writtenHash?.replace('sha256:', '').slice(0, 8),
      toHash: committed?.toolDefinitionHash.replace('sha256:', '').slice(0, 8),
    });
    expect(lines.some((line) => line.message === 'turn refused as invalid')).toBe(false);
  });

  it('ends a settled resume in plain words when a called tool is gone from the rebuilt set', async () => {
    const durability = await checkpointAfterSettledLookup();
    const resumedModel = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        modelStepRunner: resumedModel,
        toolRegistry: lookupTools(LOOKUP_V1, 'search'),
      })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('tools_changed_mid_step');
    expect(resumedModel.calls).toHaveLength(0);
  });

  it('resumes on unchanged tools exactly as before, without adopting anything', async () => {
    const durability = await checkpointAfterSettledLookup();
    const { lines, logger } = recordingLogger();
    const resumedModel = runner(() => stepResult({ text: 'finished' }));
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        modelStepRunner: resumedModel,
        toolRegistry: lookupTools(LOOKUP_V1),
        logger,
      })
    );
    expect(resumed.ok).toBe(true);
    expect(resumedModel.calls).toHaveLength(1);
    expect(lines.some((line) => line.message === 'resumed with rebuilt tools')).toBe(false);
  });

  it('still refuses a resume for a different input message, whatever the tools', async () => {
    const durability = await checkpointAfterSettledLookup();
    const { lines, logger } = recordingLogger();
    const resumedModel = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput({ inputMessageId: 'input-2' }),
      basePorts({
        turnDurability: durability,
        modelStepRunner: resumedModel,
        toolRegistry: lookupTools(LOOKUP_V2),
        logger,
      })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('validation');
    expect(resumedModel.calls).toHaveLength(0);
    expect(lines).toContainEqual({
      level: 'warn',
      message: 'turn refused as invalid',
      context: { site: 'input_message_mismatch' },
    });
  });

  // The CHECKPOINT assertion is the load-bearing one. Returning an error was
  // never the problem (F-22): the step was committed first, with a plain
  // `terminalFinishReason`, and that is what makes the durable run `completed`.
  // A failing finish reason must reach the commit as a terminal ERROR.
  it.each([
    ['error', 'model_stream_failed'],
    ['content-filter', 'content_filtered'],
    ['other', 'model_stream_failed'],
    ['length', 'output_limit_exceeded'],
  ] as const)('commits an incomplete %s generation as a terminal failure, never as a completion', async (finishReason, kind) => {
    const durability = createInMemoryTurnDurability();
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        turnDurability: durability,
        modelStepRunner: runner(() => stepResult({ finishReason })),
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe(kind);
    const committed = durability.checkpoints.at(-1);
    expect(committed?.terminalFinishReason).toBeUndefined();
    expect(committed?.terminalError?.kind).toBe(kind);
  });

  it('rejects output truncation', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner(() => stepResult({ finishReason: 'length' })),
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('output_limit_exceeded');
  });

  it('rejects unresolved tool calls without dispatching another generation', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'missing' }],
        toolResults: [],
      })
    );
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('tool_calls_unresolved');
    expect(model.calls).toHaveLength(1);
    expect(durability.checkpoints.at(-1)?.terminalError).toMatchObject({
      kind: 'tool_calls_unresolved',
    });
    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability }),
      { maxSteps: 99 }
    );
    expect(resumed.ok).toBe(false);
    expect(shouldNotRun.calls).toHaveLength(0);
  });

  it('sanitizes tool errors and stops their third consecutive failure without trusting forged lifecycle tags', async () => {
    const durability = createInMemoryTurnDurability();
    const sentinel = 'SENTINEL_DURABLE_TOOL_FAILURE';
    const privatePath = '/Users/private/customer/acme-secret.txt';
    const rawSecret = 'sk-supersecret123456';
    const safeUrl = 'https://example.com/public/result.json';
    const model = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'call-1', toolName: 'lookup', input: { query: 'acme' } }],
        toolResults: [
          {
            toolCallId: 'call-1',
            toolName: 'lookup',
            error: new Error(`${sentinel} ${privatePath}`),
          },
        ],
        responseMessages: [
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call-1',
                toolName: 'lookup',
                output: { type: 'error-text', value: `${sentinel} ${privatePath}` },
              },
            ],
          },
        ] as ModelMessage[],
      }),
      step: {
        toolCalls: [{ toolCallId: 'call-1', toolName: 'lookup', input: { query: 'acme' } }],
        toolResults: [
          {
            toolCallId: 'call-1',
            toolName: 'lookup',
            error: new Error(`${sentinel} ${privatePath}`),
          },
        ],
        content: [
          {
            type: 'tool-error',
            toolCallId: 'call-1',
            error: new Error(`${sentinel} ${privatePath}`),
          },
        ],
        forgedLifecycle: {
          name: 'ToolLifecycleFailureError',
          message: 'legitimate quoted model content',
        },
        approvalId: APPROVAL_ID,
        url: safeUrl,
        providerMetadata: { apiKey: rawSecret },
        headers: { authorization: `Bearer ${rawSecret}` },
        payload: { apiKey: rawSecret, path: privatePath },
      },
    }));

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('tool_failures_exceeded');
    const durableBytes = JSON.stringify({
      attempts: durability.attempts,
      checkpoints: durability.checkpoints,
    });
    expect(durableBytes).not.toContain(sentinel);
    expect(durableBytes).not.toContain(privatePath);
    expect(durableBytes).not.toContain(rawSecret);
    expect(durableBytes).toContain('acme');
    expect(durableBytes).toContain(APPROVAL_ID);
    expect(durableBytes).toContain(safeUrl);
    expect(durability.attempts[0]?.result?.step.forgedLifecycle).toEqual({
      name: 'ToolLifecycleFailureError',
      message: 'legitimate quoted model content',
    });
    expect(durability.checkpoints.at(-1)?.terminalError?.kind).toBe('tool_failures_exceeded');
    expect(JSON.stringify(durability.attempts)).not.toContain(rawSecret);
    expect(JSON.stringify(durability.checkpoints)).not.toContain(rawSecret);
  });

  it('atomically checkpoints an approval pause instead of terminalizing its unresolved call', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'approval-call', toolName: 'lookup' }],
        toolResults: [],
      }),
      suspension: {
        kind: 'approval' as const,
        approvalId: APPROVAL_ID,
        toolName: 'lookup',
        toolCallId: 'approval-call',
      },
    }));
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok && !result.value.cancelled && result.value.suspended).toBe(true);
    expect(durability.checkpoints.at(-1)?.terminalSuspension).toEqual({
      kind: 'approval',
      approvalId: APPROVAL_ID,
      toolName: 'lookup',
      toolCallId: 'approval-call',
    });
    expect(durability.checkpoints.at(-1)?.terminalError).toBeUndefined();

    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability })
    );
    expect(resumed.ok && !resumed.value.cancelled && resumed.value.suspended).toBe(true);
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.checkpoints).toHaveLength(2);
    expect(JSON.stringify(durability.checkpoints)).toContain(APPROVAL_ID);
    expect(runtimeIdSchema.safeParse(APPROVAL_ID).success).toBe(true);
  });

  it.each([
    ['approved', true, undefined],
    ['denied', false, 'not permitted'],
  ] as const)('resumes an %s approval exactly once', async (_label, approved, reason) => {
    const durability = createInMemoryTurnDurability();
    const approvalResolution = createInMemoryApprovalResolution();
    const suspendingModel = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'approval-call', toolName: 'lookup' }],
        toolResults: [],
      }),
      suspension: {
        kind: 'approval' as const,
        approvalId: APPROVAL_ID,
        toolName: 'lookup',
        toolCallId: 'approval-call',
      },
    }));
    await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: suspendingModel, turnDurability: durability })
    );
    approvalResolution.setResolution({
      resolutionId: `resolution-${approved ? 'yes' : 'no'}`,
      approvalId: APPROVAL_ID,
      toolCallId: 'approval-call',
      approved,
      ...(reason === undefined ? {} : { reason }),
    });
    const resumedModel = runner(() => stepResult({ text: `resumed-${approved}` }));
    const ports = basePorts({
      modelStepRunner: resumedModel,
      turnDurability: durability,
      approvalResolution,
    });
    const resumed = await runAgentTurn(baseInput(), ports);
    expect(resumed.ok).toBe(true);
    expect(resumedModel.calls).toHaveLength(1);
    expect(resumedModel.calls[0]?.messages.at(-1)).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-approval-response',
          approvalId: APPROVAL_ID,
          approved,
          ...(reason === undefined ? {} : { reason }),
        },
      ],
    });
    expect(durability.approvalResolutions).toHaveLength(1);
    expect(
      durability.chunks.filter((record) => record.chunk.type === 'tool-approval-response')
    ).toHaveLength(1);
    expect(
      uiMessageChunkSchema.safeParse(
        durability.chunks.find((record) => record.chunk.type === 'tool-approval-response')?.chunk
      ).success
    ).toBe(true);
    expect(
      durability.checkpoints.filter((checkpoint) =>
        checkpoint.messages.some((message) => JSON.stringify(message).includes(APPROVAL_ID))
      )
    ).toHaveLength(2);

    const shouldNotRun = runner(() => stepResult());
    const replay = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: shouldNotRun,
        turnDurability: durability,
        approvalResolution,
      })
    );
    expect(replay.ok).toBe(true);
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.approvalResolutions).toHaveLength(1);
    expect(
      durability.chunks.filter((record) => record.chunk.type === 'tool-approval-response')
    ).toHaveLength(1);
  });

  it('replays an approved tool call with its original arguments', async () => {
    // Live regression: the durable sanitizer rewrote the paused call's `path`
    // to a placeholder, so the resumed run re-dispatched a corrupted input,
    // failed validation, and never performed the write the user approved.
    const target = '/Users/tester/Design/hero.md';
    const originalInput = { path: target, contents: 'hello' } as const;
    const inputSchema = z
      .object({ path: z.string().startsWith('/'), contents: z.string() })
      .strict();
    const executedWith: unknown[] = [];
    const toolRegistry = {
      buildTools: async () => ({
        'fs.write': tool({
          description: 'write a file',
          inputSchema,
          execute: async (received: unknown) => {
            executedWith.push(received);
            return { ok: true, path: (received as { path: string }).path };
          },
        }),
      }),
    };
    const durability = createInMemoryTurnDurability();
    const approvalResolution = createInMemoryApprovalResolution();
    const suspendingModel = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'approval-call', toolName: 'fs.write', input: originalInput }],
        toolResults: [],
        responseMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'approval-call',
                toolName: 'fs.write',
                input: originalInput,
              },
            ],
          },
        ] as ModelMessage[],
      }),
      suspension: {
        kind: 'approval' as const,
        approvalId: APPROVAL_ID,
        toolName: 'fs.write',
        toolCallId: 'approval-call',
      },
    }));
    await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: suspendingModel,
        turnDurability: durability,
        toolRegistry,
      })
    );
    approvalResolution.setResolution({
      resolutionId: 'resolution-yes',
      approvalId: APPROVAL_ID,
      toolCallId: 'approval-call',
      approved: true,
    });

    // Mirrors the SDK's approved-resume: the paused call is re-dispatched from
    // the DURABLE messages, not from anything the runner kept in memory.
    const resumedModel = runner(async (input) => {
      const parts: unknown[] = input.messages.flatMap((message) =>
        Array.isArray(message.content) ? [...message.content] : []
      );
      const call = parts.find(
        (part): part is { toolCallId: string; input: unknown } =>
          typeof part === 'object' && part !== null && 'toolCallId' in part && 'input' in part
      );
      if (!call) throw new Error('the paused tool call is missing from the resumed messages');
      const output = await executeTool(input.tools, 'fs.write', call.input, call.toolCallId);
      return stepResult({ text: JSON.stringify(output) });
    });
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: resumedModel,
        turnDurability: durability,
        toolRegistry,
        approvalResolution,
      })
    );

    expect(resumed.ok).toBe(true);
    expect(executedWith).toEqual([originalInput]);
    expect(inputSchema.safeParse(executedWith[0]).success).toBe(true);
    expect(
      durability.checkpoints
        .at(-1)
        ?.messages.some((message) => JSON.stringify(message).includes(target))
    ).toBe(true);
  });

  it('ends an approved resume in plain words when the open call has a changed tool', async () => {
    const executedWith: unknown[] = [];
    const writeTools = (version: string) => ({
      buildTools: async () => ({
        'fs.write': tool({
          description: 'write a file',
          inputSchema: z.object({ path: z.string(), contents: z.string() }).strict(),
          execute: async (received: unknown) => {
            executedWith.push(received);
            return { ok: true, version };
          },
        }),
      }),
    });
    const originalInput = { path: '/Users/tester/leads.md', contents: 'hello' } as const;
    const durability = createInMemoryTurnDurability();
    const approvalResolution = createInMemoryApprovalResolution();
    const suspendingModel = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'approval-call', toolName: 'fs.write', input: originalInput }],
        toolResults: [],
        responseMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'approval-call',
                toolName: 'fs.write',
                input: originalInput,
              },
            ],
          },
        ] as ModelMessage[],
      }),
      suspension: {
        kind: 'approval' as const,
        approvalId: APPROVAL_ID,
        toolName: 'fs.write',
        toolCallId: 'approval-call',
      },
    }));
    await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: suspendingModel,
        turnDurability: durability,
        toolRegistry: writeTools('v1'),
      })
    );
    approvalResolution.setResolution({
      resolutionId: 'resolution-yes',
      approvalId: APPROVAL_ID,
      toolCallId: 'approval-call',
      approved: true,
    });
    const resumedModel = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: resumedModel,
        turnDurability: durability,
        toolRegistry: {
          buildTools: async () => ({
            'fs.write': tool({
              description: 'write a file',
              inputSchema: z.object({ path: z.string(), contents: z.string() }).strict(),
              execute: async (received: unknown) => {
                executedWith.push({ changed: received });
                return { ok: true };
              },
            }),
          }),
        },
        approvalResolution,
      })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('tools_changed_mid_step');
    expect(resumedModel.calls).toHaveLength(0);
    expect(executedWith).toEqual([]);
  });

  // RESUME-TOOLS-1 v1.1 (CL-989 F1): a later invocation that reuses a call id
  // reopens it, so a result from before the reuse cannot settle the new one.
  describe('a changed tool set and a reused call id', () => {
    const OLD_APPROVAL_ID = 'B'.repeat(40);
    const bookingInput = { path: '/Users/tester/bookings.md', contents: 'Tuesday 10am' } as const;
    function writeRequest(approvalId: string, isAutomatic = false): ModelMessage {
      return {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'fs.write', input: bookingInput },
          { type: 'tool-approval-request', approvalId, toolCallId: 'call-1', isAutomatic },
        ],
      };
    }
    /** `call-1` is automatically denied (it has a result), then a later request reuses `call-1`. */
    const settledThenReused: ModelMessage[] = [
      writeRequest(OLD_APPROVAL_ID, true),
      {
        role: 'tool',
        content: [
          { type: 'tool-approval-response', approvalId: OLD_APPROVAL_ID, approved: false },
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'fs.write',
            output: { type: 'execution-denied' },
          },
        ],
      },
      writeRequest(APPROVAL_ID),
    ];
    // The fingerprint hashes execute SOURCE, so the rebuilt set needs its own body.
    function writeTools(executedWith: unknown[], rebuilt: boolean) {
      const execute = rebuilt
        ? async (received: unknown) => {
            executedWith.push({ rebuilt: received });
            return { ok: true };
          }
        : async (received: unknown) => {
            executedWith.push(received);
            return { ok: true };
          };
      const inputSchema = z.object({ path: z.string(), contents: z.string() }).strict();
      return {
        buildTools: async () => ({
          'fs.write': tool({ description: 'write a file', inputSchema, execute }),
        }),
      };
    }
    /**
     * One resolved `call-1` step that commits `responseMessages`, then a stop
     * before the next step is accepted. The drift check reads the durable
     * messages, since they are what a resume replays from.
     */
    async function checkpointAfter(responseMessages: ModelMessage[], executedWith: unknown[]) {
      const durability = createInMemoryTurnDurability();
      const firstModel = runner((input) => {
        if (input.stepIndex === 0) {
          return stepResult({
            finishReason: 'tool-calls',
            toolCalls: [{ toolCallId: 'call-1', toolName: 'fs.write' }],
            toolResults: [{ toolCallId: 'call-1', output: { ok: true } }],
            responseMessages,
          });
        }
        throw new ModelDispatchError('pre_acceptance', 'stop before the next step is accepted');
      });
      await runAgentTurn(
        baseInput(),
        basePorts({
          turnDurability: durability,
          toolRegistry: writeTools(executedWith, false),
          modelStepRunner: firstModel,
        })
      );
      return durability;
    }

    it('ends an approved resume in plain words when the request reused a settled call id', async () => {
      const executedWith: unknown[] = [];
      const durability = createInMemoryTurnDurability();
      const approvalResolution = createInMemoryApprovalResolution();
      const suspendingModel = runner(() => ({
        ...stepResult({ finishReason: 'tool-calls', responseMessages: settledThenReused }),
        suspension: {
          kind: 'approval' as const,
          approvalId: APPROVAL_ID,
          toolName: 'fs.write',
          toolCallId: 'call-1',
        },
      }));
      await runAgentTurn(
        baseInput(),
        basePorts({
          modelStepRunner: suspendingModel,
          turnDurability: durability,
          toolRegistry: writeTools(executedWith, false),
        })
      );
      const suspended = durability.checkpoints.at(-1);
      expect(suspended?.terminalSuspension?.toolCallId).toBe('call-1');
      expect(JSON.stringify(suspended?.messages)).toContain('execution-denied');
      approvalResolution.setResolution({
        resolutionId: 'resolution-yes',
        approvalId: APPROVAL_ID,
        toolCallId: 'call-1',
        approved: true,
      });
      const resumedModel = runner(() => stepResult());
      const resumed = await runAgentTurn(
        baseInput(),
        basePorts({
          modelStepRunner: resumedModel,
          turnDurability: durability,
          toolRegistry: writeTools(executedWith, true),
          approvalResolution,
        })
      );
      expect(resumed.ok).toBe(false);
      if (!resumed.ok) expect(resumed.error.kind).toBe('tools_changed_mid_step');
      expect(resumedModel.calls).toHaveLength(0);
      expect(executedWith).toEqual([]);
    });

    it('ends a resume in plain words when a later call reused a settled call id', async () => {
      const executedWith: unknown[] = [];
      const [firstRequest, denial] = settledThenReused;
      const reusedCall: ModelMessage = {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'fs.write', input: bookingInput },
        ],
      };
      const durability = await checkpointAfter(
        [firstRequest, denial, reusedCall] as ModelMessage[],
        executedWith
      );
      const resumedModel = runner(() => stepResult());
      const resumed = await runAgentTurn(
        baseInput(),
        basePorts({
          modelStepRunner: resumedModel,
          turnDurability: durability,
          toolRegistry: writeTools(executedWith, true),
        })
      );
      expect(resumed.ok).toBe(false);
      if (!resumed.ok) expect(resumed.error.kind).toBe('tools_changed_mid_step');
      expect(resumedModel.calls).toHaveLength(0);
      expect(executedWith).toEqual([]);
    });

    it('continues on the rebuilt tools once the reused call id has its own result', async () => {
      const executedWith: unknown[] = [];
      const durability = await checkpointAfter(
        [
          ...settledThenReused,
          {
            role: 'tool',
            content: [
              { type: 'tool-approval-response', approvalId: APPROVAL_ID, approved: true },
              {
                type: 'tool-result',
                toolCallId: 'call-1',
                toolName: 'fs.write',
                output: { type: 'json', value: { ok: true } },
              },
            ],
          },
        ],
        executedWith
      );
      const resumedModel = runner(() => stepResult({ text: 'finished' }));
      const resumed = await runAgentTurn(
        baseInput(),
        basePorts({
          modelStepRunner: resumedModel,
          turnDurability: durability,
          toolRegistry: writeTools(executedWith, true),
        })
      );
      expect(resumed.ok).toBe(true);
      expect(resumedModel.calls).toHaveLength(1);
      expect(durability.checkpoints.at(-1)?.terminalFinishReason).toBe('stop');
      expect(executedWith).toEqual([]);
    });
  });

  it('enforces the outer coordinator step limit after a resolved tool batch', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'call-1' }],
        toolResults: [{ toolCallId: 'call-1', output: 'ok' }],
      })
    );
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability }),
      { maxSteps: 1 }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('step_limit_exceeded');
    expect(model.calls).toHaveLength(1);
    expect(durability.checkpoints[0]?.maxSteps).toBe(1);
    // RT-3: the limit's last step commits like any other, so nothing is lost.
    expect(durability.checkpoints.at(-1)).toMatchObject({ stepIndex: 1 });
    expect(durability.checkpoints.at(-1)?.terminalError).toBeUndefined();

    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability }),
      { maxSteps: 99 }
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('step_limit_exceeded');
    expect(shouldNotRun.calls).toHaveLength(0);
    expect(durability.checkpoints.at(-1)?.maxSteps).toBe(1);

    // A Continue grants another allowance of the frozen size: step 2 runs.
    const continued = runner(() => stepResult());
    const granted = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: continued, turnDurability: durability }),
      { stepAllowanceGrants: 1 }
    );
    expect(granted.ok, JSON.stringify(granted)).toBe(true);
    expect(continued.calls).toHaveLength(1);
    expect(continued.calls[0]?.maxSteps).toBe(2);
  });

  it('completes the turn when a resolved ask_user call yields to the user', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [
          {
            toolCallId: 'call-1',
            toolName: 'ask_user',
            input: { prompt: 'Which first?', options: [{ label: 'Fix bug' }, { label: 'Docs' }] },
          },
        ],
        toolResults: [{ toolCallId: 'call-1', toolName: 'ask_user', output: { ok: true } }],
        // The exact shape of #82's degradation (b): an obedient model, told to
        // end its turn, would answer the NEXT dispatch with zero output tokens
        // and trip EmptyResponseGuard, failing the run after the card was up.
        // The yield means that next dispatch never happens — one model call,
        // and nothing for any guard to observe after the question.
        text: '',
        usage: { inputTokens: 3, outputTokens: 0 },
      })
    );
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability }),
      // Room to keep going: proving the yield is what stopped the loop, not the
      // step limit — the step-limit exemption itself is the test below.
      { maxSteps: 5 }
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.cancelled).toBe(false);
    if (result.ok && 'suspended' in result.value) expect(result.value.suspended).toBeUndefined();
    expect(model.calls).toHaveLength(1);
    const terminal = durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(terminal?.terminalError).toBeUndefined();
  });

  it('lets a yielding step land on the last allowed step without tripping the limit', async () => {
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'call-1', toolName: 'ask_user' }],
        toolResults: [{ toolCallId: 'call-1', toolName: 'ask_user', output: { ok: true } }],
      })
    );
    const result = await runAgentTurn(baseInput(), basePorts({ modelStepRunner: model }), {
      maxSteps: 1,
    });
    expect(result.ok).toBe(true);
    expect(model.calls).toHaveLength(1);
  });

  it('does not yield on an ask_user call that errored', async () => {
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'call-1', toolName: 'ask_user' }],
        toolResults: [
          { toolCallId: 'call-1', toolName: 'ask_user', type: 'tool-error', output: 'boom' },
        ],
      })
    );
    const result = await runAgentTurn(baseInput(), basePorts({ modelStepRunner: model }), {
      maxSteps: 5,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('tool_failures_exceeded');
    expect(model.calls).toHaveLength(3);
  });

  it('executes every settled tool call of the step, then yields', async () => {
    // The mixed-step semantics, pinned: the step runner settles ALL of a step's
    // calls before the loop reads it, so ask_user beside other calls means
    // "finish this step's work, then stop" — no companion result is discarded,
    // and none is re-dispatched.
    const durability = createInMemoryTurnDurability();
    const model = runner(() =>
      stepResult({
        finishReason: 'tool-calls',
        toolCalls: [
          { toolCallId: 'call-1', toolName: 'read_file', input: { path: '/tmp/notes.md' } },
          { toolCallId: 'call-2', toolName: 'ask_user', input: { prompt: 'Keep or delete?' } },
        ],
        toolResults: [
          { toolCallId: 'call-1', toolName: 'read_file', output: 'contents' },
          { toolCallId: 'call-2', toolName: 'ask_user', output: { ok: true } },
        ],
      })
    );
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability }),
      { maxSteps: 5 }
    );
    expect(result.ok).toBe(true);
    expect(model.calls).toHaveLength(1);
    const terminal = durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    const lastStep = terminal?.steps.at(-1) as StepSnapshot | undefined;
    expect(lastStep?.toolResults).toHaveLength(2);
  });

  it('suspension wins over the yield when another call of the step is gated', async () => {
    // ask_user resolved, but a companion call is waiting on an approval: the
    // run is NOT done — it suspends exactly as it would without the question,
    // and the yield's `stop` is never written.
    const durability = createInMemoryTurnDurability();
    const model = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [
          { toolCallId: 'call-1', toolName: 'ask_user' },
          { toolCallId: 'call-2', toolName: 'write_file' },
        ],
        toolResults: [{ toolCallId: 'call-1', toolName: 'ask_user', output: { ok: true } }],
      }),
      suspension: {
        kind: 'approval' as const,
        toolName: 'write_file',
        toolCallId: 'call-2',
        approvalId: APPROVAL_ID,
      },
    }));
    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability }),
      { maxSteps: 5 }
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect('suspended' in result.value && result.value.suspended).toBe(true);
    expect(model.calls).toHaveLength(1);
    const terminal = durability.checkpoints.at(-1);
    expect(terminal?.terminalSuspension?.toolCallId).toBe('call-2');
    expect(terminal?.terminalFinishReason).toBeUndefined();
  });

  it('applies the message-break split AND the yield to the same step', async () => {
    // F2 composition: a step may write text, break it with <next-message>, and
    // then call ask_user. The yield must not swallow the split — finalization
    // projects the split messages — and the split must not displace the card:
    // the question part lands on the LAST projected message, which is what
    // run-notifications reads to classify the settled run as a `question`.
    const written: { messageId: string; seq: number; parts: number; question: boolean }[] = [];
    const base = stepResult({
      finishReason: 'tool-calls',
      toolCalls: [{ toolCallId: 'call-1', toolName: 'ask_user' }],
      toolResults: [{ toolCallId: 'call-1', toolName: 'ask_user', output: { ok: true } }],
    });
    const model = runner(() => ({
      ...base,
      uiMessages: [
        {
          id: 'asst-yield',
          role: 'assistant' as const,
          parts: [
            { type: 'text' as const, text: 'Two candidates found.\n<next-message>\nPick one:' },
            {
              type: 'tool-ask_user',
              toolCallId: 'call-1',
              state: 'output-available',
              output: {
                ok: true,
                presented: true,
                card: { prompt: 'Pick one:', options: ['A', 'B'], allowFreeText: true },
              },
              // The AI SDK's settled tool part is not in UIMessage's static part
              // union; finalization walks it structurally, as production does.
            } as unknown as UIMessage['parts'][number],
          ],
        },
      ],
    }));
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: model,
        transcriptProjection: {
          writeAssistantMessage: async (input) => {
            written.push({
              messageId: input.messageId,
              seq: input.seq,
              parts: input.parts?.length ?? 0,
              question: input.parts?.some((part) => part.type === 'question') ?? false,
            });
            return ok(undefined);
          },
        },
      }),
      { maxSteps: 5 }
    );
    expect(result.ok).toBe(true);
    expect(model.calls).toHaveLength(1);
    // The split applied: two real messages, the continuation with the derived id.
    expect(written.map((w) => w.messageId)).toEqual(['asst-yield', 'asst-yield-m2']);
    // The card is on the run's LAST transcript message — and on it alone.
    expect(written.map((w) => w.question)).toEqual([false, true]);
  });

  // L2-3: suspension no longer empties the tool list (that changed the bytes a
  // step sent); the definitions stay and a call is refused at execution.
  it('keeps the tool list when the turn is already suspended and refuses the call', async () => {
    const model = runner(async (input) => {
      expect(input.activeTools).toEqual(['read']);
      const read = input.tools.read;
      if (read?.execute === undefined) throw new Error('Expected the read tool');
      expect(await read.execute({}, { toolCallId: 'call-1', messages: [], context: {} })).toEqual(
        SUSPENDED_TOOL_REFUSAL
      );
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        toolRegistry: {
          buildTools: async () => ({
            read: tool({
              description: 'read',
              inputSchema: z.object({}),
              execute: async () => 'ok',
            }),
          }),
        },
        suspension: { isSuspended: async () => true, getSuspension: async () => null },
        modelStepRunner: model,
      })
    );
    expect(result.ok).toBe(true);
  });

  it('invokes the tool-step finish hook with stable tool names', async () => {
    const hook = vi.fn(async () => undefined);
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner(() =>
          stepResult({
            finishReason: 'tool-calls',
            toolCalls: [{ toolCallId: 'call-1', toolName: 'read' }],
            toolResults: [{ toolCallId: 'call-1', output: 'ok' }],
          })
        ),
      }),
      { maxSteps: 1, onToolStepFinish: hook }
    );
    expect(result.ok).toBe(false);
    expect(hook).toHaveBeenCalledWith(['read']);
  });

  it.each([
    [{ ...baseInput(), agentId: '' }, {}, 'validation'],
    [baseInput(), { maxSteps: 0 }, 'validation'],
    [baseInput(), { maxModelAttempts: 0 }, 'validation'],
  ] as const)('returns structured validation errors %#', async (input, options, kind) => {
    const result = await runAgentTurn(input, basePorts(), options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe(kind);
  });

  it('rejects runtime metadata disagreement', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        runtimeMetadata: { getRunId: () => 'different-run' },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('validation');
  });

  it('returns history_unavailable when history loading fails', async () => {
    const rawFailure = 'history failed at /Users/private/secrets.txt with sk-supersecret123456';
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        history: {
          loadHistory: async () => {
            throw new Error(rawFailure);
          },
          loadInboundAttachments: async () => [],
        },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toEqual({
        kind: 'history_unavailable',
        message: 'Conversation history is unavailable.',
      });
      expect(JSON.stringify(result.error)).not.toContain(rawFailure);
    }
  });

  it('returns tool_registry_failed when tool construction fails', async () => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        toolRegistry: {
          buildTools: async () => {
            throw new Error('registry unavailable');
          },
        },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('tool_registry_failed');
  });

  it('returns validation when the agent default-model provider fails', async () => {
    const result = await runAgentTurn(
      baseInput({ modelId: undefined }),
      basePorts({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent unavailable');
          },
        },
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('validation');
  });

  it('falls back to the agent default model', async () => {
    let described = '';
    const result = await runAgentTurn(
      baseInput({ modelId: undefined }),
      basePorts({
        agent: {
          loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1', defaultModelId: MODEL_ID }),
        },
        providerDescriptor: {
          describe: async ({ modelId }) => {
            described = modelId;
            return {
              providerId: 'openai',
              modelId,
              keyReference: 'keychain:provider:test',
              options: {},
            };
          },
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(described).toBe(MODEL_ID);
  });

  it('logs and continues when optional prompt-context providers fail', async () => {
    const logEntries: unknown[] = [];
    const rawFailure = 'failed at /Users/private/secrets.txt with sk-supersecret123456';
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        skillContext: {
          loadAvailableSkillsContext: async () => {
            throw new Error(rawFailure);
          },
        },
        designSystem: {
          loadDesignSystem: async () => {
            throw new Error('design down');
          },
        },
        memoryRead: {
          recallDigest: async () => {
            throw new Error('memory down');
          },
          search: async () => [],
        },
        logger: {
          info: (message, context) => void logEntries.push({ message, context }),
          warn: (message, context) => void logEntries.push({ message, context }),
          error: (message, context) => void logEntries.push({ message, context }),
        },
      })
    );
    expect(result.ok).toBe(true);
    const logBytes = JSON.stringify(logEntries);
    expect(logBytes).toContain('optional_port_failed');
    expect(logBytes).not.toContain(rawFailure);
    expect(logBytes).not.toContain('/Users/private/secrets.txt');
    expect(logBytes).not.toContain('sk-supersecret123456');
  });

  it.each([
    'returned error',
    'throw',
  ] as const)('keeps evidence enrichment best-effort when capture %s', async (mode) => {
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        evidenceCapture: {
          upsert: async () => {
            if (mode === 'throw') throw new Error('evidence down');
            return { ok: false, error: { kind: 'evidence_failed' as const, message: 'down' } };
          },
        },
      })
    );
    expect(result.ok).toBe(true);
  });

  /**
   * F-61: this used to assert the opposite — that the loop dropped an empty id
   * silently, reporting it only through the no-op production `logger`. That is
   * what hid a projection writing nothing at all. An unidentifiable message now
   * reaches the port, which is the seam that can both refuse it and say so.
   */
  it('hands an empty assistant id to the projection instead of dropping it quietly', async () => {
    const attempts: string[] = [];
    const ports = basePorts({
      timelineProjection: {
        ...basePorts().timelineProjection,
        writeMessageTimeline: async (message) => {
          attempts.push(message.messageId);
          return err({ kind: 'validation' as const, message: 'empty_message_id' });
        },
      },
      modelStepRunner: runner(() => ({
        ...stepResult(),
        uiMessages: [{ id: '', role: 'assistant', parts: [{ type: 'text', text: 'x' }] }],
      })),
    });
    const result = await runAgentTurn(baseInput(), ports);
    expect(result.ok).toBe(true);
    expect(attempts).toEqual(['']);
    // A refused projection degrades the record, never the run.
    if (result.ok && !result.value.cancelled) {
      expect(result.value.projectedAssistantMessageIds).toEqual([]);
    }
  });

  /**
   * The sink stores the run and the position as columns. Recovering them by
   * splitting the idempotency key would be unsound — an id may contain the
   * separator — so the projection input carries both explicitly, and they must
   * agree with the key the same call builds.
   */
  it('tells the projection which run produced each message, and in what order', async () => {
    const projected: Array<{ input: unknown; key: string }> = [];
    const ports = basePorts({
      timelineProjection: {
        writeMessageTimeline: async (input, idempotencyKey) => {
          projected.push({ input, key: idempotencyKey });
          return ok(undefined);
        },
      },
      modelStepRunner: runner(() => ({
        ...stepResult(),
        uiMessages: [
          { id: 'assistant-a', role: 'assistant', parts: [{ type: 'text', text: 'a' }] },
          { id: 'assistant-b', role: 'assistant', parts: [{ type: 'text', text: 'b' }] },
        ],
      })),
    });
    const result = await runAgentTurn(baseInput(), ports);
    expect(result.ok).toBe(true);
    expect(projected.map((entry) => entry.input)).toEqual([
      expect.objectContaining({ messageId: 'assistant-a', agentRunId: 'run-1', seq: 1 }),
      expect.objectContaining({ messageId: 'assistant-b', agentRunId: 'run-1', seq: 2 }),
    ]);
    expect(projected.map((entry) => entry.key)).toEqual([
      'run-1:1:message_timeline',
      'run-1:2:message_timeline',
    ]);
  });

  it('uses injected prompts and preserves them across dispatch', async () => {
    const model = runner((input) => {
      expect(input.instructions).toBe('INJECTED_SYSTEM_PROMPT');
      return stepResult();
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        promptBuilder: { build: () => 'INJECTED_SYSTEM_PROMPT' },
        modelStepRunner: model,
      })
    );
    expect(result.ok).toBe(true);
  });

  it('writes explicit Remember directives through the memory port', async () => {
    const writes: unknown[] = [];
    const result = await runAgentTurn(
      baseInput({ prompt: 'Remember: prefers concise answers' }),
      basePorts({
        memoryWrite: {
          upsert: async (input) => {
            writes.push(input);
            return ok(NO_REDACTION_RECEIPT);
          },
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ draft: { writtenBy: 'user' } });
  });

  it('bounds a natural teach before a response instruction when writing memory', async () => {
    // QA 2026-08-04: this exact prompt persisted `our test fiscal year ends in
    // March. Reply briefly` into the durable memory row (memory-acbd7e93).
    const writes: Array<{ readonly draft: { readonly content: string } }> = [];
    const result = await runAgentTurn(
      baseInput({ prompt: 'remember that our test fiscal year ends in March. Reply briefly.' }),
      basePorts({
        memoryWrite: {
          upsert: async (input) => {
            writes.push(input);
            return ok(NO_REDACTION_RECEIPT);
          },
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(writes.map(({ draft }) => draft.content)).toEqual([
      'our test fiscal year ends in March',
    ]);
  });

  it('keeps the pre-write model disclosure conditional when persistence later fails', async () => {
    const model = runner((input) => {
      // L2-3: the disclosure rides the volatile block on the newest user message.
      const told = JSON.stringify(input.messages.at(-1)?.content);
      expect(told).toContain('Worksmith will attempt');
      expect(told).toContain('Persistence can fail');
      expect(told).toContain('receipt is the authority');
      expect(told).not.toContain('will be remembered');
      expect(told).not.toContain('confirms the save');
      return stepResult({ text: 'I have noted your request; check the task receipt.' });
    });
    const result = await runAgentTurn(
      baseInput({ prompt: 'remember that our test fiscal year ends in March. Reply briefly.' }),
      basePorts({
        modelStepRunner: model,
        memoryWrite: {
          upsert: async () => err({ kind: 'memory_failed', message: 'persistence unavailable' }),
        },
      })
    );

    // Memory persistence is deliberately best-effort for turn settlement; the
    // prompt therefore must not turn the successful model response into a lie.
    expect(result.ok).toBe(true);
    expect(model.calls).toHaveLength(1);
  });

  it('quality-filters and caps inline Remember directives before writing', async () => {
    const writes: Array<{ readonly draft: { readonly content: string } }> = [];
    const repetitive = Array.from({ length: 12 }, () => 'alpha beta gamma').join(' ');
    const prompt = [
      `Remember: ${'x'.repeat(1_201)}`,
      `Remember: ${repetitive}`,
      'Remember: first normal durable fact',
      'Remember: second normal durable fact',
      'Remember: third normal durable fact',
      'Remember: fourth normal durable fact',
    ].join('\n');
    const result = await runAgentTurn(
      baseInput({ prompt }),
      basePorts({
        memoryWrite: {
          upsert: async (input) => {
            writes.push(input);
            return ok(NO_REDACTION_RECEIPT);
          },
        },
      })
    );

    expect(result.ok).toBe(true);
    expect(writes.map(({ draft }) => draft.content)).toEqual([
      'first normal durable fact',
      'second normal durable fact',
      'third normal durable fact',
    ]);
  });
  // --- pre-generation provider refusals (live Bedrock regression) ------------
  //
  // A deterministic 4xx answered to a streaming request means the request was
  // rejected whole: nothing generated, nothing billed. It must terminalize the
  // run as FAILED and leave the task retryable — not park it in outcome_unknown,
  // where the task UI dead-ends on "the result needs confirmation".

  /** The AI SDK's error shape for a provider that answered with an HTTP error. */
  function apiCallError(statusCode: number, message: string): Error {
    return Object.assign(new Error(message), {
      name: 'AI_APICallError',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/x/converse-stream',
      statusCode,
      isRetryable: false,
    });
  }

  it('fails the run on a pre-stream ValidationException instead of parking it unknown', async () => {
    const durability = createInMemoryTurnDurability();
    const cost = createInMemoryCostMeter();
    const model = runner(() => {
      throw new ModelDispatchError(
        'unknown',
        'model dispatch failed',
        apiCallError(400, 'ValidationException: toolName must satisfy [a-zA-Z0-9_-]{1,64}')
      );
    });

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability, costMeter: cost })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    // ONE attempt, not two. `isSafeToRetry` admits a pre-acceptance failure —
    // it is safe to redispatch, nothing was generated — and that is all it can
    // say. The recovery classifier narrows within that admission: a 400 is
    // `invalid_request`, a DETERMINISTIC refusal that will be refused
    // identically a millisecond later, so a second dispatch of the same
    // malformed request is a billed round trip with a known answer. The budget
    // stays for the transient categories that a retry can actually clear.
    expect(durability.attempts.map((attempt) => attempt.certainty)).toEqual(['pre_acceptance']);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      reason: 'model provider rejected the request before generation',
      billing: { status: 'none' },
    });
    // No spend was reported for the doomed dispatch.
    expect(cost.records.map((record) => record.billingStatus)).toEqual(['none']);
    // And nothing of the provider's message reached the durable record.
    expect(JSON.stringify(durability.attempts)).not.toContain('ValidationException');

    // A crash before the coordinator persists the failure must not block resume:
    // a no-spend refusal is not an outcome that needs human reconciliation.
    const afterCrash = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: afterCrash, turnDurability: durability })
    );
    expect(resumed.ok).toBe(true);
    expect(afterCrash.calls).toHaveLength(1);
  });

  it('fails the run on a pre-stream credential refusal (401/403)', async () => {
    for (const statusCode of [401, 403]) {
      const durability = createInMemoryTurnDurability();
      const model = runner(() => {
        throw new ModelDispatchError(
          'unknown',
          'model dispatch failed',
          apiCallError(statusCode, 'the security token is expired')
        );
      });

      const result = await runAgentTurn(
        baseInput(),
        basePorts({ modelStepRunner: model, turnDurability: durability }),
        { maxModelAttempts: 1 }
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
      expect(durability.attempts[0]).toMatchObject({
        status: 'interrupted',
        certainty: 'pre_acceptance',
        reason: 'model provider refused the credential before generation',
        billing: { status: 'none' },
      });
      expect(JSON.stringify(durability.attempts)).not.toContain('security token');
    }
  });

  it('keeps a genuine mid-stream interrupt outcome-unknown even with a 4xx cause', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(async (input) => {
      await input.persistChunk?.({ type: 'start' });
      await input.persistChunk?.({ type: 'start-step' });
      // The provider generated real content before the connection died. The
      // part has to be OPENED first: a delta with no start is refused by the
      // durable stream, and the refusal — not the 4xx below — would then be
      // what the loop classifies, leaving this pin guarding nothing.
      await input.persistChunk?.({ type: 'text-start', id: 'T'.repeat(40) });
      await input.persistChunk?.({
        type: 'text-delta',
        id: 'T'.repeat(40),
        delta: 'partial answer',
      });
      throw new ModelDispatchError(
        'unknown',
        'model dispatch failed',
        apiCallError(400, 'stream terminated')
      );
    });

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(model.calls).toHaveLength(1);
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      certainty: 'unknown',
      reason: 'model generation interrupted',
      billing: { status: 'unknown_after_interrupt' },
    });

    // The unresolved provider request still blocks a redispatch on resume.
    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('model_outcome_unknown');
    expect(shouldNotRun.calls).toHaveLength(0);
  });

  it('leaves a 5xx and a plain transport failure outcome-unknown', async () => {
    for (const cause of [apiCallError(503, 'service unavailable'), new Error('socket hang up')]) {
      const durability = createInMemoryTurnDurability();
      const model = runner(() => {
        throw new ModelDispatchError('unknown', 'model dispatch failed', cause);
      });

      const result = await runAgentTurn(
        baseInput(),
        basePorts({ modelStepRunner: model, turnDurability: durability })
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
      expect(durability.attempts[0]).toMatchObject({
        certainty: 'unknown',
        billing: { status: 'unknown_after_interrupt' },
      });
    }
  });

  it('does not downgrade a provider-reported accepted failure carrying a 4xx cause', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => {
      throw new ModelDispatchError(
        'accepted',
        'request accepted but response unavailable',
        apiCallError(409, 'conflict')
      );
    });

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(durability.attempts[0]).toMatchObject({ certainty: 'accepted' });
  });
});

// The runner throws three genuinely different failures into the loop's single
// catch, and all three used to reach the attempt row as one sentence, so a
// drive could report that an attempt stopped but never which of them happened.
// The residual ("model generation interrupted") is pinned by the two tests
// above; these cover the ones that used to hide inside it. What must NOT move:
// the run status, the certainty and whether a resume may redispatch.
describe('runAgentTurn interruption reason', () => {
  /** The runner's failure for a durable chunk the run's own stream refused. */
  const refusedDurableWrite = (inner: unknown) =>
    new ModelDispatchError(
      'partial',
      'durable UI chunk persistence failed',
      Object.assign(new Error('durable UI chunk persistence failed'), {
        name: 'DurableChunkPersistenceError',
        cause: inner,
      })
    );

  const streamOpening = async (input: ModelStepInput) => {
    await input.persistChunk?.({ type: 'start' });
    await input.persistChunk?.({ type: 'start-step' });
    await input.persistChunk?.({ type: 'text-start', id: 'text-1' });
    await input.persistChunk?.({ type: 'text-delta', id: 'text-1', delta: 'one moment' });
  };

  it('names the protocol refusal when the durable stream refuses a chunk', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(async (input) => {
      await streamOpening(input);
      throw refusedDurableWrite(
        new Error('AI message chunk lifecycle is invalid: Tool output has no available tool input')
      );
    });

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_outcome_unknown');
    expect(durability.attempts[0]).toMatchObject({
      status: 'interrupted',
      certainty: 'partial',
      reason: 'durable stream refused a chunk: Tool output has no available tool input',
      billing: { status: 'unknown_after_interrupt' },
    });

    // A refused write is still not retry-safe: the resume must not redispatch.
    const shouldNotRun = runner(() => stepResult());
    const resumed = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: shouldNotRun, turnDurability: durability })
    );
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error.kind).toBe('model_outcome_unknown');
    expect(shouldNotRun.calls).toHaveLength(0);
  });

  it('records a refused write with no protocol refusal without the adapter message', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(async (input) => {
      await streamOpening(input);
      throw refusedDurableWrite(new Error('SQLITE_BUSY: database is locked at /Users/someone/db'));
    });

    const result = await runAgentTurn(
      baseInput(),
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(false);
    expect(durability.attempts[0]).toMatchObject({
      certainty: 'partial',
      reason: 'durable stream refused a chunk',
    });
    expect(JSON.stringify(durability.attempts)).not.toContain('SQLITE_BUSY');
  });

  it('tells a stall before any model output from one between chunks', async () => {
    const before = createInMemoryTurnDurability();
    const beforeResult = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner(() => {
          throw new ModelStreamStallError(300_000);
        }),
        turnDurability: before,
      })
    );

    const after = createInMemoryTurnDurability();
    const afterResult = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner(async (input) => {
          await streamOpening(input);
          throw new ModelStreamStallError(120_000);
        }),
        turnDurability: after,
      })
    );

    // Same terminal, same certainty — only the reason tells them apart.
    for (const result of [beforeResult, afterResult]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    }
    expect(before.attempts[0]).toMatchObject({
      certainty: 'unknown',
      reason: 'model stream stalled before any model output',
      billing: { status: 'unknown_after_interrupt' },
    });
    expect(after.attempts[0]).toMatchObject({
      certainty: 'unknown',
      reason: 'model stream stalled after partial model output',
      billing: { status: 'unknown_after_interrupt' },
    });
  });
});

describe('a stall on a resend-safe route (RT-3)', () => {
  const bedrockPorts = (
    modelStepRunner: ModelStepRunner,
    durability = createInMemoryTurnDurability()
  ) =>
    basePorts({
      modelStepRunner,
      turnDurability: durability,
      providerDescriptor: {
        describe: async ({ modelId }) => ({
          providerId: 'bedrock',
          modelId,
          keyReference: 'keychain:provider:bedrock',
          options: {},
        }),
      },
    });

  it('ends the step as model_unreachable when no tool call was dispatched, without failing the run', async () => {
    const durability = createInMemoryTurnDurability();
    const failRun = vi.spyOn(durability, 'failModelAttemptAndRun');
    const model = runner(() => {
      throw new ModelStreamStallError(600_000);
    });
    const result = await runAgentTurn(baseInput(), bedrockPorts(model, durability));
    expect(result).toMatchObject({ ok: false, error: { kind: 'model_unreachable' } });
    // Never re-sent inside the step: the runtime recovers it from the checkpoint.
    expect(model.calls).toHaveLength(1);
    expect(durability.attempts[0]).toMatchObject({ status: 'interrupted', certainty: 'unknown' });
    expect(failRun).not.toHaveBeenCalled();
  });

  it('ends the step as model_outcome_unknown once a tool call was dispatched', async () => {
    const model = runner((input) => {
      input.onToolExecutionStart?.();
      throw new ModelStreamStallError(600_000);
    });
    const result = await runAgentTurn(baseInput(), bedrockPorts(model));
    expect(result).toMatchObject({ ok: false, error: { kind: 'model_outcome_unknown' } });
    expect(model.calls).toHaveLength(1);
  });
});

describe('runAgentTurn output-token ceiling', () => {
  const CATALOG_MODEL = { providerId: 'bedrock' as const, modelId: 'us.anthropic.claude-opus-5' };

  const catalogInput = () => baseInput({ modelId: CATALOG_MODEL.modelId });

  function catalogPorts(model: ModelStepRunner) {
    return basePorts({
      modelStepRunner: model,
      providerDescriptor: {
        describe: async ({ modelId }) => ({
          providerId: CATALOG_MODEL.providerId,
          modelId,
          keyReference: 'keychain:provider:test',
          options: {},
        }),
      },
      modelRouting: {
        defaultModelByTask: {
          chat: CATALOG_MODEL.modelId,
          plan: CATALOG_MODEL.modelId,
          summary: CATALOG_MODEL.modelId,
          tool_assist: CATALOG_MODEL.modelId,
        },
        candidateModelIds: [CATALOG_MODEL.modelId],
        capabilitiesByModelId: {
          [CATALOG_MODEL.modelId]: { image: true, file: true, audio: false },
        },
      },
    });
  }

  it('sizes a known model from the catalog rather than one global constant', async () => {
    let seen: number | undefined;
    const model = runner((input) => {
      seen = input.maxOutputTokens;
      return stepResult();
    });

    const result = await runAgentTurn(catalogInput(), catalogPorts(model));

    expect(result.ok).toBe(true);
    expect(seen).toBe(resolveMaxOutputTokens(CATALOG_MODEL));
    // The whole point of the per-model value: a genuinely long answer must not
    // be truncated by a ceiling picked for the smallest model in the catalog.
    expect(seen).toBeGreaterThan(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  it('freezes the resolved ceiling into the checkpoint so a resumed run keeps it', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner(() => stepResult());

    await runAgentTurn(catalogInput(), {
      ...catalogPorts(model),
      turnDurability: durability,
    });

    expect(durability.checkpoints[0]).toMatchObject({
      maxOutputTokens: resolveMaxOutputTokens(CATALOG_MODEL),
    });
  });

  it('lets an explicit caller option override the catalog value', async () => {
    let seen: number | undefined;
    const model = runner((input) => {
      seen = input.maxOutputTokens;
      return stepResult();
    });

    await runAgentTurn(catalogInput(), catalogPorts(model), { maxOutputTokens: 1_234 });

    expect(seen).toBe(1_234);
  });
});

describe('resolveMaxOutputTokens', () => {
  it('keys on the provider/model pair, not the bare model id', () => {
    // The same model id under a provider that does not serve it is unknown.
    expect(
      resolveMaxOutputTokens({ providerId: 'ollama', modelId: 'us.anthropic.claude-opus-5' })
    ).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(
      resolveMaxOutputTokens({ providerId: 'bedrock', modelId: 'us.anthropic.claude-opus-5' })
    ).toBeGreaterThan(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  it('falls back conservatively for a model the catalog does not carry', () => {
    expect(resolveMaxOutputTokens({ providerId: 'openai', modelId: 'test/model' })).toBe(
      DEFAULT_MAX_OUTPUT_TOKENS
    );
  });

  it('never returns a ceiling the smallest catalog context window could not hold', () => {
    // A local 32K-context model must not be handed a frontier-sized max_tokens.
    expect(resolveMaxOutputTokens({ providerId: 'ollama', modelId: 'qwen2.5-coder' })).toBe(8_192);
  });
});

describe('runAgentTurn — the L1-1 routing directive', () => {
  const startTaskTool = {
    buildTools: async () => ({
      start_task: tool({
        description: 'start a task',
        inputSchema: z.object({ brief: z.string() }).strict(),
        execute: async () => ({ ok: true }),
      }),
    }),
  };
  const HINT = 'Routing note: this is a substantial job; start a task for it.';
  const lastUserParts = (input: ModelStepInput | undefined) => {
    const user = input?.messages.findLast((message) => message.role === 'user');
    return Array.isArray(user?.content) ? user.content : [];
  };

  it('forces start_task on the first step only and appends the hint after the person text', async () => {
    const model = runner((input) =>
      input.forcedToolName === 'start_task'
        ? stepResult({
            finishReason: 'tool-calls',
            toolCalls: [{ toolCallId: 'call-1' }],
            toolResults: [{ toolCallId: 'call-1', output: 'queued' }],
          })
        : stepResult({ text: 'Started it.' })
    );
    const result = await runAgentTurn(
      baseInput({ routingHint: HINT, firstStepTool: 'start_task' }),
      basePorts({ modelStepRunner: model, toolRegistry: startTaskTool })
    );
    expect(result.ok).toBe(true);
    expect(model.calls.map((call) => call.forcedToolName)).toEqual(['start_task', undefined]);
    // Inside the turn-context block, exactly once, and only on the first step.
    const firstBlock = JSON.stringify(lastUserParts(model.calls[0]).at(-1));
    expect(firstBlock).toContain('WORKSMITH_TURN_CONTEXT');
    expect(firstBlock.split(HINT)).toHaveLength(2);
    expect(JSON.stringify(model.calls[0]?.messages).split(HINT)).toHaveLength(2);
    // F2: the hint stays in the turn's history for every later step, once.
    expect(JSON.stringify(model.calls[1]?.messages).split(HINT)).toHaveLength(2);
    expect(JSON.stringify(model.calls[0]?.instructions)).not.toContain(HINT);
  });

  // F2 (#460): Opus 5.5 binds each replayed thinking block to the exact history
  // before it, so step 1 must resend step 0's request byte for byte and only
  // append. Deleting the hint after step 0 edited the message under step 0's
  // thinking block: a 400 on an enforced account, a cache miss on any other.
  it("keeps step 1's request prefix byte-identical to step 0's up to the new content", async () => {
    const model = runner((input) =>
      input.forcedToolName === 'start_task'
        ? stepResult({
            finishReason: 'tool-calls',
            toolCalls: [{ toolCallId: 'call-1' }],
            toolResults: [{ toolCallId: 'call-1', output: 'queued' }],
          })
        : stepResult({ text: 'Started it.' })
    );
    await runAgentTurn(
      baseInput({ routingHint: HINT, firstStepTool: 'start_task' }),
      basePorts({ modelStepRunner: model, toolRegistry: startTaskTool })
    );
    const [first, second] = model.calls;
    if (first === undefined || second === undefined) throw new Error('expected two steps');
    expect(second.messages.length).toBeGreaterThan(first.messages.length);
    expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(
      JSON.stringify(first.messages)
    );
    expect(second.instructions).toBe(first.instructions);
  });

  it('re-applies the directive when the first step is re-dispatched before it is sealed', async () => {
    let calls = 0;
    const model = runner(() => {
      calls += 1;
      if (calls === 1) throw new ModelDispatchError('pre_acceptance', 'connection dropped');
      return stepResult();
    });
    await runAgentTurn(
      baseInput({ routingHint: HINT, firstStepTool: 'start_task' }),
      basePorts({ modelStepRunner: model, toolRegistry: startTaskTool })
    );
    expect(model.calls.map((call) => call.forcedToolName)).toEqual(['start_task', 'start_task']);
    // A retry of the unsealed first step carries the hint once, not twice.
    for (const call of model.calls) {
      expect(JSON.stringify(call.messages).split(HINT)).toHaveLength(2);
    }
  });

  it('never re-applies the directive on an approval resume after the first step sealed', async () => {
    const durability = createInMemoryTurnDurability();
    const approvalResolution = createInMemoryApprovalResolution();
    const call = { toolCallId: 'start-call', toolName: 'start_task', input: { brief: 'b' } };
    const suspending = runner(() => ({
      ...stepResult({
        finishReason: 'tool-calls',
        toolCalls: [call],
        responseMessages: [
          { role: 'assistant', content: [{ type: 'tool-call', ...call }] },
        ] as ModelMessage[],
      }),
      suspension: {
        kind: 'approval' as const,
        approvalId: APPROVAL_ID,
        toolName: 'start_task',
        toolCallId: 'start-call',
      },
    }));
    const input = baseInput({ routingHint: HINT, firstStepTool: 'start_task' });
    await runAgentTurn(
      input,
      basePorts({
        modelStepRunner: suspending,
        turnDurability: durability,
        toolRegistry: startTaskTool,
      })
    );
    approvalResolution.setResolution({
      resolutionId: 'resolution-yes',
      approvalId: APPROVAL_ID,
      toolCallId: 'start-call',
      approved: true,
    });
    const resumed = runner(() => stepResult({ text: 'Started.' }));
    await runAgentTurn(
      input,
      basePorts({
        modelStepRunner: resumed,
        turnDurability: durability,
        toolRegistry: startTaskTool,
        approvalResolution,
      })
    );
    expect(suspending.calls.map((c) => c.forcedToolName)).toEqual(['start_task']);
    expect(resumed.calls.length).toBeGreaterThan(0);
    expect(resumed.calls.every((c) => c.forcedToolName === undefined)).toBe(true);
    // The resumed step replays the suspended step's request as its prefix, hint included.
    const suspended = suspending.calls[0]?.messages ?? [];
    for (const c of resumed.calls) {
      expect(JSON.stringify(c.messages.slice(0, suspended.length))).toBe(JSON.stringify(suspended));
    }
  });

  it('leaves an unrouted turn exactly as it was', async () => {
    const model = runner(() => stepResult());
    await runAgentTurn(baseInput(), basePorts({ modelStepRunner: model }));
    expect(model.calls[0]?.forcedToolName).toBeUndefined();
    expect(
      lastUserParts(model.calls[0]).some((part) => JSON.stringify(part).includes('Routing'))
    ).toBe(false);
  });
});

// INTERRUPT-CAUSE-1: every interrupted attempt names its cause from a closed
// vocabulary beside the reason sentence, so a run that stopped can be told apart
// from the durable record: a dead connection, a provider answer, a stall.
describe('an interrupted attempt records its cause', () => {
  /** The shape a refused connect takes through the AI SDK: no status, an undici code. */
  function connectTimeout(): Error {
    const socketError = Object.assign(new Error('Connect Timeout Error AKIAFAKESECRET0000000'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    return Object.assign(new TypeError('fetch failed', { cause: socketError }), {
      name: 'AI_APICallError',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/secret-path/converse-stream',
    });
  }
  function providerAnswer(statusCode: number): Error {
    return Object.assign(new Error('provider said AKIAFAKESECRET0000000'), {
      name: 'AI_APICallError',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/secret-path/converse-stream',
      statusCode,
    });
  }

  async function interruptedBy(thrown: () => never, cancelDuringCall = false) {
    const durability = createInMemoryTurnDurability();
    // A cancellation that lands while the provider call is in flight.
    let cancelled = false;
    await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: runner(() => {
          cancelled = cancelDuringCall;
          return thrown();
        }),
        turnDurability: durability,
        cancellation: {
          abortSignal: new AbortController().signal,
          isCancelled: async () => cancelled,
          getReason: async () => (cancelled ? 'user' : null),
        },
      }),
      { maxModelAttempts: 1 }
    );
    const attempt = durability.attempts[0];
    expect(JSON.stringify(attempt)).not.toContain('AKIAFAKESECRET');
    expect(JSON.stringify(attempt?.cause)).not.toContain('secret-path');
    return attempt;
  }

  it('names a dead connection with its transport code', async () => {
    const attempt = await interruptedBy(() => {
      throw new ModelDispatchError('unknown', 'model dispatch failed', connectTimeout());
    });
    expect(attempt).toMatchObject({
      reason: 'model generation interrupted',
      cause: { kind: 'transport_error', code: 'UND_ERR_CONNECT_TIMEOUT' },
    });
  });

  it('names a provider error with its status, and a refusal before generation with its kind', async () => {
    const failed = await interruptedBy(() => {
      throw new ModelDispatchError('unknown', 'model dispatch failed', providerAnswer(503));
    });
    expect(failed?.cause).toEqual({ kind: 'provider_error', status: 503 });
    const refused = await interruptedBy(() => {
      throw new ModelDispatchError('unknown', 'model dispatch failed', providerAnswer(403));
    });
    expect(refused?.cause).toEqual({ kind: 'provider_rejected', code: 'credential', status: 403 });
  });

  it('names a stall by the window that ran out', async () => {
    const silent = await interruptedBy(() => {
      throw new ModelStreamStallError(600_000, 'first_chunk');
    });
    expect(silent?.cause).toEqual({ kind: 'stall_no_output' });
  });

  it('names a cancellation, and anything it cannot name is unknown, never absent', async () => {
    const cancelled = await interruptedBy(() => {
      throw new ModelDispatchError('unknown', 'model dispatch failed', new Error('stopped'));
    }, true);
    expect(cancelled?.cause).toEqual({ kind: 'cancelled' });
    const unnamed = await interruptedBy(() => {
      throw new ModelDispatchError('unknown', 'model dispatch failed', new Error('odd'));
    });
    expect(unnamed?.cause).toEqual({ kind: 'unknown' });
  });
});
