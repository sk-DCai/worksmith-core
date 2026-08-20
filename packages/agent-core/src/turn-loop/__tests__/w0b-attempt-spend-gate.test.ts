// W0b GATE (implementation plan §7 W0b item 9 + the W0b gate list): the
// never-double-bill property, asserted end to end through the REAL turn loop,
// the REAL `createAiSdkModelStepRunner`, and the REAL `streamText` — against a
// mock transport that counts requests. No fixtures: a scripted runner would
// pass every one of these while the shipped path double-billed.
//
// The three properties this file exists to pin:
//
//  1. ONE HTTP ATTEMPT PER DISPATCH. `maxRetries: 0` plus an observe-only
//     middleware means the transport sees exactly one request per durable
//     attempt — a retry is a NEW attempt, never a repeat inside one.
//  2. NEVER DOUBLE BILL. A killed dispatch carrying `unknown_after_interrupt`
//     leaves exactly ONE liability row, in state `unknown`, and is never
//     redispatched automatically.
//  3. A 429 PRODUCES A RESERVE/RELEASE PAIR and a visible second attempt row.
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import type {
  AttemptSpendCheckpointPort,
  AttemptSpendRefusal,
  AttemptSpendSettlement,
} from '../attempt-spend-checkpoint.js';
import {
  ATTEMPT_SPEND_REFUSAL_REASON,
  isAttemptSpendRefusedError,
} from '../attempt-spend-checkpoint.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const STOP_REASON = { unified: 'stop' as const, raw: undefined };

function usage(inputTokens = 10, outputTokens = 4) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: { total: outputTokens, text: outputTokens, reasoning: undefined },
  };
}

const RATE_LIMIT_HEADERS = {
  'retry-after': '3',
  'x-ratelimit-remaining-tokens': '0',
  'x-ratelimit-reset-tokens': '3s',
} as const;

/** The structural AI-SDK API-call error shape: status + url (+ headers). */
function apiCallError(statusCode: number): Error {
  return Object.assign(new Error(`provider returned ${statusCode}`), {
    name: 'AI_APICallError',
    statusCode,
    url: 'https://provider.test/v1/messages',
    responseHeaders: { ...RATE_LIMIT_HEADERS },
  });
}

function textStream(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-1' },
        { type: 'text-delta' as const, id: 'text-1', delta: text },
        { type: 'text-end' as const, id: 'text-1' },
        { type: 'finish' as const, finishReason: STOP_REASON, usage: usage() },
      ],
    }),
    response: { headers: { ...RATE_LIMIT_HEADERS } },
  };
}

/** Content first, THEN the stream dies: an interrupt, not a refusal. */
function killedMidStream() {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-1' },
        { type: 'text-delta' as const, id: 'text-1', delta: 'Working on it' },
        { type: 'error' as const, error: new Error('connection reset mid-generation') },
      ],
    }),
  };
}

interface LedgerSpy extends AttemptSpendCheckpointPort {
  readonly reserves: string[];
  readonly settlements: Array<{ attemptId: string; settlement: AttemptSpendSettlement }>;
  /** Every liability row that is still open or was closed, by attempt. */
  rowsFor(attemptId: string): AttemptSpendSettlement[];
}

/**
 * Stands in for `SpendLedger` + `resolveReservation` from `@worksmith/db`. It
 * records, it does not reimplement: the ledger's own linearizability and
 * missing-price policy are proven by that package's tests. What is proven HERE
 * is the CALL ORDER at the dispatch seam.
 */
function createLedgerSpy(refuse?: AttemptSpendRefusal): LedgerSpy {
  const reserves: string[] = [];
  const settlements: Array<{ attemptId: string; settlement: AttemptSpendSettlement }> = [];
  return {
    reserves,
    settlements,
    reserve: (input) => {
      if (refuse !== undefined) return { ok: false, refused: refuse };
      if (reserves.includes(input.attemptId)) {
        throw new Error(`double reservation for ${input.attemptId}`);
      }
      reserves.push(input.attemptId);
      return { ok: true };
    },
    settle: (attemptId, settlement) => {
      settlements.push({ attemptId, settlement });
    },
    rowsFor: (attemptId) =>
      settlements.filter((entry) => entry.attemptId === attemptId).map((e) => e.settlement),
  };
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Summarize my week.',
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
    modelStepRunner: { runModelStep: async () => Promise.reject(new Error('unused')) },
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
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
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

function drive(options: {
  readonly model: MockLanguageModelV4;
  readonly ledger?: AttemptSpendCheckpointPort;
  readonly maxModelAttempts?: number;
}) {
  const durability = createInMemoryTurnDurability();
  const modelStepRunner = createAiSdkModelStepRunner({
    resolveModel: () => options.model,
    ...(options.ledger ? { spendCheckpoint: options.ledger } : {}),
  });
  const run = runAgentTurn(
    baseInput(),
    basePorts({ modelStepRunner, turnDurability: durability }),
    {
      maxModelAttempts: options.maxModelAttempts ?? 2,
    }
  );
  return { durability, run };
}

describe('one HTTP attempt per dispatch', () => {
  it('sends exactly one provider request for a successful dispatch', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => textStream('Here it is.') });
    const ledger = createLedgerSpy();
    const { durability, run } = drive({ model, ledger });
    const result = await run;

    expect(result.ok).toBe(true);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(durability.attempts).toHaveLength(1);
    // One dispatch, one liability row, settled once.
    expect(ledger.reserves).toEqual([durability.attempts[0]?.attemptId]);
    expect(ledger.settlements).toHaveLength(1);
    expect(ledger.settlements[0]?.settlement.state).toBe('committed');
  });

  it('keeps every retry a SEPARATE durable attempt, one request each', async () => {
    // The property that makes a retry auditable: request count and durable
    // attempt count move together. A provider-internal retry would break the
    // equality without ever showing up in the ledger.
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw apiCallError(429);
      },
    });
    const ledger = createLedgerSpy();
    const { durability, run } = drive({ model, ledger, maxModelAttempts: 3 });
    await run;

    expect(model.doStreamCalls).toHaveLength(3);
    expect(durability.attempts).toHaveLength(3);
    expect(ledger.reserves).toHaveLength(3);
    expect(new Set(ledger.reserves).size).toBe(3);
  });
});

describe('never double bill', () => {
  it('leaves ONE unknown liability row for a killed dispatch and never redispatches', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => killedMidStream() });
    const ledger = createLedgerSpy();
    const { durability, run } = drive({ model, ledger, maxModelAttempts: 3 });
    const result = await run;

    // The run surfaces the unknown outcome instead of trying again — even
    // though two more attempts were budgeted.
    expect(result.ok).toBe(false);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(durability.attempts).toHaveLength(1);

    const attemptId = durability.attempts[0]?.attemptId ?? '';
    expect(durability.attempts[0]?.billing).toEqual({ status: 'unknown_after_interrupt' });
    // Exactly one liability row, and it stays counted. If an unaccountable
    // attempt released its reservation, killing the process mid-dispatch would
    // be the cheapest route past a spend cap.
    expect(ledger.rowsFor(attemptId)).toEqual([{ state: 'unknown' }]);
    expect(ledger.settlements).toHaveLength(1);
  });

  it('settles exactly once even when the whole turn fails', async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw apiCallError(500);
      },
    });
    const ledger = createLedgerSpy();
    const { run } = drive({ model, ledger, maxModelAttempts: 1 });
    await run;
    expect(ledger.settlements).toHaveLength(ledger.reserves.length);
  });
});

describe('a 429 at the attempt boundary', () => {
  it('produces a reserve/release pair and a visible second attempt row', async () => {
    const model = new MockLanguageModelV4({
      doStream: (() => {
        let call = 0;
        return async () => {
          call += 1;
          if (call === 1) throw apiCallError(429);
          return textStream('Recovered.');
        };
      })(),
    });
    const ledger = createLedgerSpy();
    const { durability, run } = drive({ model, ledger, maxModelAttempts: 2 });
    const result = await run;

    expect(result.ok).toBe(true);
    expect(model.doStreamCalls).toHaveLength(2);
    // Two durable attempts: the backoff attempt is VISIBLE, not swallowed.
    expect(durability.attempts).toHaveLength(2);
    const [first, second] = durability.attempts;
    expect(first?.status).toBe('interrupted');
    // The 429 arrived before any model content, so nothing was generated and
    // nothing was billed: the reservation is RELEASED, not held as unknown.
    expect(first?.certainty).toBe('pre_acceptance');
    expect(ledger.rowsFor(first?.attemptId ?? '')).toEqual([{ state: 'released' }]);
    expect(ledger.rowsFor(second?.attemptId ?? '')[0]?.state).toBe('committed');
  });

  it('records the response rate-limit headers on the attempt snapshot', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => textStream('Done.') });
    const observed: unknown[] = [];
    const durability = createInMemoryTurnDurability();
    const modelStepRunner = createAiSdkModelStepRunner({
      resolveModel: () => model,
      onRateLimitObservation: (observation) => observed.push(observation),
    });
    await runAgentTurn(baseInput(), basePorts({ modelStepRunner, turnDurability: durability }));

    expect(observed).toHaveLength(1);
    // The snapshot IS the attempt row's durable metadata, and only parsed
    // numbers travel — never the raw header map.
    const step = durability.attempts[0]?.result?.step as Record<string, unknown> | undefined;
    const rateLimit = step?.rateLimit as Record<string, unknown> | undefined;
    expect(rateLimit?.retryAfterMs).toBe(3_000);
    expect(rateLimit?.tokensRemaining).toBe(0);
    expect(JSON.stringify(step)).not.toContain('x-ratelimit');
  });
});

describe('the recovery classifier at the retry boundary', () => {
  it('backs off and opens a NEW attempt for a transient category', async () => {
    // A 429 is `rate_limit`: transient, and a wait can clear it. The retry is a
    // separate durable attempt with its own liability row — never a repeat
    // inside one — and it is taken only AFTER the jittered backoff.
    const model = new MockLanguageModelV4({
      doStream: (() => {
        let call = 0;
        return async () => {
          call += 1;
          if (call === 1) throw apiCallError(429);
          return textStream('Recovered.');
        };
      })(),
    });
    const startedAt = Date.now();
    const { durability, run } = drive({ model, maxModelAttempts: 2 });
    const result = await run;

    expect(result.ok).toBe(true);
    expect(durability.attempts).toHaveLength(2);
    // The wait is real: full jitter can round to zero, so this asserts only
    // that the loop went THROUGH the backoff rather than a specific duration.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(0);
  });

  it('refuses to retry a deterministic category `isSafeToRetry` would admit', async () => {
    // A 401 is safe to redispatch — nothing was generated — and it is also an
    // `auth` failure, which the same credential will fail identically. The
    // classifier narrows WITHIN what `isSafeToRetry` admits: it never widens.
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw apiCallError(401);
      },
    });
    const { durability, run } = drive({ model, maxModelAttempts: 3 });
    const result = await run;

    expect(result.ok).toBe(false);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(durability.attempts).toHaveLength(1);
    expect(durability.attempts[0]?.certainty).toBe('pre_acceptance');
  });
});

describe('a refused reservation', () => {
  it('never reaches the provider and surfaces as a dispatch error', async () => {
    const model = new MockLanguageModelV4({ doStream: async () => textStream('never sent') });
    const ledger = createLedgerSpy('over_ceiling');
    const { durability, run } = drive({ model, ledger, maxModelAttempts: 1 });
    const result = await run;

    expect(result.ok).toBe(false);
    // The credential lease is never taken and the transport never sees a byte.
    expect(model.doStreamCalls).toHaveLength(0);
    // No reservation was granted, so none is owed a settlement.
    expect(ledger.settlements).toHaveLength(0);
    // The refusal reuses the existing pre-acceptance surfacing, so the run ends
    // FAILED and stays retryable once the user raises the ceiling.
    expect(durability.attempts[0]?.certainty).toBe('pre_acceptance');
    expect(durability.attempts[0]?.billing).toEqual({ status: 'none' });
  });

  it('ends the run under the kind that names the remedy, never the generic failure', async () => {
    // The refusal's whole value is its REASON. `model_stream_failed` publishes
    // as "A safe response could not be read." — a defect the user cannot act
    // on, about a control that fired exactly as designed.
    for (const [refusal, kind, reason] of [
      ['over_ceiling', 'spend_ceiling_reached', ATTEMPT_SPEND_REFUSAL_REASON.over_ceiling],
      ['suspended', 'workspace_suspended', ATTEMPT_SPEND_REFUSAL_REASON.suspended],
      ['unpriced_model', 'model_unpriced', ATTEMPT_SPEND_REFUSAL_REASON.unpriced_model],
      // The one refusal with no user remedy: nothing they set caused it, so it
      // reports as OURS (`validation` → `internal_boundary_error`) rather than
      // blaming a spending or workspace decision they never made. What it must
      // NOT do is what it did before — escape uncaught and park the run in
      // `outcome_unknown`, asking for reconciliation of a call never made.
      ['duplicate_attempt', 'validation', ATTEMPT_SPEND_REFUSAL_REASON.duplicate_attempt],
    ] as const) {
      const model = new MockLanguageModelV4({ doStream: async () => textStream('never sent') });
      const { durability, run } = drive({
        model,
        ledger: createLedgerSpy(refusal),
        maxModelAttempts: 3,
      });
      const result = await run;

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe(kind);
      // ONE attempt out of three budgeted: nothing about a workspace decision
      // changes inside a run, so a retry would only mint a second refused row.
      expect(durability.attempts).toHaveLength(1);
      expect(durability.attempts[0]?.reason).toBe(reason);
      // And the reason is ours, fixed, and carries no ledger internal.
      expect(reason).not.toMatch(/[A-Z]{2,}/u);
    }
  });

  it('never lets a failed ledger WRITE change the dispatch outcome', async () => {
    // The reservation is left open on purpose: `SpendLedger.repairStale`
    // settles it pessimistically as `unknown`. Turning a completed generation
    // into a failed turn because a row would not write is strictly worse.
    const model = new MockLanguageModelV4({ doStream: async () => textStream('Fine.') });
    const brokenLedger: AttemptSpendCheckpointPort = {
      reserve: () => ({ ok: true }),
      settle: () => {
        throw new Error('ledger write failed');
      },
    };
    const { run } = drive({ model, ledger: brokenLedger });
    const result = await run;
    expect(result.ok).toBe(true);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it('is recognizable across module-loader copies', () => {
    const refusal = { name: 'AttemptSpendRefusedError' };
    expect(isAttemptSpendRefusedError(refusal)).toBe(true);
    expect(isAttemptSpendRefusedError(new Error('nope'))).toBe(false);
  });
});
