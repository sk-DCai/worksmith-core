// The failover SEAM inside the turn loop (implementation plan §7 W4 acceptance
// 3, the agent-core half): a 429 on the pinned source is put to the source
// layer, a legal rung is redispatched as a NEW durable attempt on the FALLBACK
// source, and a post-acceptance failure never reaches the source layer at all.
//
// The freeze itself is not asserted here — it is the app-side port's, over the
// real `InferenceSourcesStore` — because agent-core may not import
// `@worksmith/db` or `@worksmith/inference` (the `package-dag-agent-core` cruise
// rule). What this file pins is the contract between the two.
import type { ModelMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepInput,
  ModelStepResult,
  ProviderDescriptor,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  SourceFailoverPort,
} from '../types.js';

const MODEL_ID = 'pinned/model';
const FALLBACK_MODEL_ID = 'fallback/model';

const FALLBACK_PROVIDER: ProviderDescriptor = {
  providerId: 'anthropic',
  modelId: FALLBACK_MODEL_ID,
  keyReference: 'keychain:provider:fallback',
  options: {},
};

/** The structural shape the classifier reads: an AI-SDK API call error. */
function rateLimited(): Error {
  return Object.assign(new Error('provider returned 429'), {
    name: 'AI_APICallError',
    statusCode: 429,
    url: 'https://provider.test/v1/messages',
  });
}

function stepResult(text: string): ModelStepResult {
  return {
    uiMessages: [{ id: `asst-${text}`, role: 'assistant', parts: [{ type: 'text', text }] }],
    responseMessages: [{ role: 'assistant', content: text }] as ModelMessage[],
    step: { text, toolCalls: [], toolResults: [] },
    finishReason: 'stop',
    usage: { inputTokens: 3, outputTokens: 2 },
  };
}

function runner(
  implementation: (input: ModelStepInput) => ModelStepResult
): RunAgentTurnPorts['modelStepRunner'] & { readonly calls: ModelStepInput[] } {
  const calls: ModelStepInput[] = [];
  return {
    calls,
    async runModelStep(input) {
      calls.push(input);
      return implementation(input);
    },
  };
}

function basePorts(overrides: Partial<RunAgentTurnPorts>): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: runner(() => stepResult('done')),
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
        modelId,
        keyReference: 'keychain:provider:pinned',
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
    memoryWrite: {
      upsert: async () => ok({ redaction: { applied: false, patterns: [] } }),
    },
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

const INPUT: RunAgentTurnInput = {
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'input-1',
  prompt: 'hello',
  hasAttachments: false,
  modelId: MODEL_ID,
  agentRunId: 'run-1',
};

function fallbackPort(): SourceFailoverPort {
  return {
    onRateLimitedDispatch: vi.fn(async () => ({
      kind: 'fallback' as const,
      sourceId: 'source-pinned',
      cooldownUntil: '2026-08-21T10:05:00.000Z',
      target: { sourceId: 'source-fallback', provider: FALLBACK_PROVIDER },
    })),
  };
}

describe('the turn loop’s source-failover seam', () => {
  it('redispatches a 429 on the fallback rung as a new durable attempt', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner((input) => {
      if (input.provider.modelId === MODEL_ID) throw rateLimited();
      return stepResult('recovered');
    });
    const port = fallbackPort();

    const result = await runAgentTurn(
      INPUT,
      basePorts({ modelStepRunner: model, turnDurability: durability, sourceFailover: port })
    );

    expect(result.ok).toBe(true);
    expect(port.onRateLimitedDispatch).toHaveBeenCalledTimes(1);
    // The second dispatch went to the FALLBACK source, not a second try at the
    // frozen one — and it did so without waiting out the frozen source's window.
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, FALLBACK_MODEL_ID]);
    // Two DURABLE attempts, the second naming the rung it actually called.
    expect(durability.attempts).toHaveLength(2);
    expect(durability.attempts[0]?.provider).toBeUndefined();
    expect(durability.attempts[1]?.provider).toEqual(FALLBACK_PROVIDER);
    expect(durability.attempts[1]?.attemptId).not.toBe(durability.attempts[0]?.attemptId);
    // The generation advanced, so the partial stream is discarded exactly as a
    // retry's is — a fallback is not a continuation.
    expect(durability.resets.map((reset) => reset.reason)).toEqual(['retry']);
  });

  it('tells the source layer which pairs the step has already dispatched', async () => {
    const model = runner((input) => {
      if (input.provider.modelId === MODEL_ID) throw rateLimited();
      return stepResult('recovered');
    });
    const port = fallbackPort();
    await runAgentTurn(INPUT, basePorts({ modelStepRunner: model, sourceFailover: port }));
    expect(port.onRateLimitedDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'rate_limit',
        certainty: 'pre_acceptance',
        attempted: [{ providerId: 'openai', modelId: MODEL_ID }],
      })
    );
  });

  it('bakes the fallback rung into the next checkpoint, so the step after it stays there', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner((input) => {
      if (input.provider.modelId === MODEL_ID) throw rateLimited();
      return stepResult('recovered');
    });
    await runAgentTurn(
      INPUT,
      basePorts({
        modelStepRunner: model,
        turnDurability: durability,
        sourceFailover: fallbackPort(),
      })
    );
    const latest = durability.checkpoints.at(-1);
    expect(latest?.provider).toEqual(FALLBACK_PROVIDER);
  });

  it('NEVER consults the source layer for a post-acceptance failure', async () => {
    const port = fallbackPort();
    const model = runner(() => {
      throw new ModelDispatchError('accepted', 'stream died after content', undefined, {
        status: 'unknown_after_interrupt',
      });
    });

    const result = await runAgentTurn(
      INPUT,
      basePorts({ modelStepRunner: model, sourceFailover: port })
    );

    expect(result.ok).toBe(false);
    expect(port.onRateLimitedDispatch).not.toHaveBeenCalled();
    expect(model.calls).toHaveLength(1);
  });

  it('leaves a composition with no source layer behaving exactly as before', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner((input) => {
      if (input.generation === 0) throw rateLimited();
      return stepResult('recovered');
    });

    const result = await runAgentTurn(
      INPUT,
      basePorts({ modelStepRunner: model, turnDurability: durability })
    );

    expect(result.ok).toBe(true);
    // The plain W0b retry: same rung, one backoff, one reset.
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, MODEL_ID]);
    expect(durability.attempts.every((attempt) => attempt.provider === undefined)).toBe(true);
  });

  it('falls through to the recovery decision when the source layer offers no rung', async () => {
    const port: SourceFailoverPort = {
      onRateLimitedDispatch: vi.fn(async () => ({
        kind: 'frozen' as const,
        sourceId: 'source-pinned',
        cooldownUntil: '2026-08-21T10:05:00.000Z',
        refusedBecause: 'no_chain_declared' as const,
      })),
    };
    const model = runner((input) => {
      if (input.generation === 0) throw rateLimited();
      return stepResult('recovered');
    });

    const result = await runAgentTurn(
      INPUT,
      basePorts({ modelStepRunner: model, sourceFailover: port })
    );

    expect(result.ok).toBe(true);
    expect(port.onRateLimitedDispatch).toHaveBeenCalledTimes(1);
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, MODEL_ID]);
  });
});

// BEDROCK-FAILOVER-1: own-key Bedrock is a resend-safe route, so its failures
// meet the transport retry (L1-7b) first. A rate limit refused BEFORE
// acceptance must still reach the source layer, before any re-send.
describe('a rate limit on a resend-safe route (BEDROCK-FAILOVER-1)', () => {
  const bedrockDescriptor: RunAgentTurnPorts['providerDescriptor'] = {
    describe: async ({ modelId }) => ({
      providerId: 'bedrock',
      modelId,
      keyReference: 'keychain:provider:pinned',
      options: {},
    }),
  };
  /** A short transport budget and a clock that jumps 10 s per reading: one re-send, then exhausted. */
  const oneResend = () => {
    let clock = 0;
    return { transportRetryBudgetMs: 1_000, now: () => (clock += 10_000) };
  };
  const throttled = (): Error =>
    Object.assign(rateLimited(), {
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/pinned/converse-stream',
    });
  const noChain = (): SourceFailoverPort => ({
    onRateLimitedDispatch: vi.fn(async () => ({
      kind: 'frozen' as const,
      sourceId: 'source-pinned',
      cooldownUntil: '2026-10-02T09:01:00.000Z',
      refusedBecause: 'no_chain_declared' as const,
    })),
  });

  it('moves to the fallback at once instead of re-sending the throttled source', async () => {
    const durability = createInMemoryTurnDurability();
    const model = runner((input) => {
      if (input.provider.modelId === MODEL_ID) throw throttled();
      return stepResult('recovered');
    });
    const port = fallbackPort();

    const result = await runAgentTurn(
      INPUT,
      basePorts({
        modelStepRunner: model,
        turnDurability: durability,
        providerDescriptor: bedrockDescriptor,
        sourceFailover: port,
      }),
      oneResend()
    );

    expect(result.ok).toBe(true);
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, FALLBACK_MODEL_ID]);
    expect(port.onRateLimitedDispatch).toHaveBeenCalledTimes(1);
    expect(port.onRateLimitedDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'rate_limit',
        certainty: 'pre_acceptance',
        billingStatus: 'none',
        attempted: [{ providerId: 'bedrock', modelId: MODEL_ID }],
      })
    );
    expect(durability.attempts[1]?.provider).toEqual(FALLBACK_PROVIDER);
  });

  it('with no chain, keeps the transport retry and ends model_unreachable, consulting once', async () => {
    const model = runner(() => {
      throw throttled();
    });
    const port = noChain();

    const result = await runAgentTurn(
      INPUT,
      basePorts({
        modelStepRunner: model,
        providerDescriptor: bedrockDescriptor,
        sourceFailover: port,
      }),
      oneResend()
    );

    expect(result).toMatchObject({ ok: false, error: { kind: 'model_unreachable' } });
    // The same re-send as before the fix…
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, MODEL_ID]);
    // …and the source layer is asked once per pair per step, not on every re-send.
    expect(port.onRateLimitedDispatch).toHaveBeenCalledTimes(1);
  });

  it('never consults the source layer for a 429 after model output began', async () => {
    const calls: ModelStepInput[] = [];
    const model: RunAgentTurnPorts['modelStepRunner'] & { readonly calls: ModelStepInput[] } = {
      calls,
      async runModelStep(input) {
        calls.push(input);
        if (input.generation === 0) {
          await input.persistChunk?.({ type: 'start' });
          await input.persistChunk?.({ type: 'start-step' });
          await input.persistChunk?.({ type: 'text-start', id: 'text-1' });
          await input.persistChunk?.({ type: 'text-delta', id: 'text-1', delta: 'Adding' });
          throw throttled();
        }
        return stepResult('recovered');
      },
    };
    const port = fallbackPort();

    const result = await runAgentTurn(
      INPUT,
      basePorts({
        modelStepRunner: model,
        providerDescriptor: bedrockDescriptor,
        sourceFailover: port,
      }),
      oneResend()
    );

    expect(result.ok).toBe(true);
    expect(port.onRateLimitedDispatch).not.toHaveBeenCalled();
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, MODEL_ID]);
  });

  it('leaves a plain connection cut to the transport retry', async () => {
    const model = runner((input) => {
      if (input.generation === 0) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        });
      }
      return stepResult('recovered');
    });
    const port = fallbackPort();

    const result = await runAgentTurn(
      INPUT,
      basePorts({
        modelStepRunner: model,
        providerDescriptor: bedrockDescriptor,
        sourceFailover: port,
      }),
      oneResend()
    );

    expect(result.ok).toBe(true);
    expect(port.onRateLimitedDispatch).not.toHaveBeenCalled();
    expect(model.calls.map((call) => call.provider.modelId)).toEqual([MODEL_ID, MODEL_ID]);
  });
});
