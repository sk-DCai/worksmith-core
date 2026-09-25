// L5d END TO END, driven through the REAL `runAgentTurn`.
//
// WHY THROUGH THE LOOP. Every claim here is about a SEQUENCE — a turn that does
// not wait for its own summary, a summary that lands for the turn after it, a
// provider refusal that becomes a smaller request, a process that dies between
// the summarize and the write. A unit test of the hooks proves the cut is
// balanced; only the loop proves the thread is still usable afterwards.

import type { ModelMessage, UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import type {
  TranscriptSummaryPort,
  TranscriptSummaryRecord,
  WriteTranscriptSummaryInput,
} from '../../projection/transcript-summary-port.js';
import { err, ok } from '../../shared/result.js';
import { CompactionTaskScheduler, compactionTaskKey } from '../compaction-task.js';
import type { HistorySummarizerPort } from '../history-summarizer.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepInput,
  ModelStepRunner,
  RunAgentTurnInput,
  RunAgentTurnPorts,
} from '../types.js';

/** Sonnet-class: 200 000 window, 64 000 output ceiling — a 136 000-token trigger. */
const MODEL_ID = 'claude-sonnet-4-5';

const MODEL_ROUTING = {
  defaultModelByTask: { chat: MODEL_ID, plan: MODEL_ID, summary: MODEL_ID, tool_assist: MODEL_ID },
  candidateModelIds: [],
  capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
} as const;

/** The single-flight identity every leg here waits on. */
const THREAD_KEY = compactionTaskKey({
  agentId: 'agent-1',
  source: MODEL_ID,
  model: MODEL_ID,
});

/** A model surface far past a 136 000-token trigger, cheap to build. */
function heavyHistory(turns = 4_000): readonly ModelMessage[] {
  return Array.from({ length: turns }, (_unused, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${index}: ${'context '.repeat(40)}`,
  })) as ModelMessage[];
}

/** One completed tool round trip that wrote a file, plus an inline artifact. */
function artifactTurns(): readonly ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-a',
          toolName: 'fs.write',
          input: { path: '/Users/sk/Reports/pricing-q3.csv' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-a',
          toolName: 'fs.write',
          output: { type: 'json', value: { ok: true } },
        },
      ],
    },
    { role: 'assistant', content: '<artifact title="Q3 pricing" kind="markdown">…</artifact>' },
  ] as ModelMessage[];
}

/** A runner that answers, recording every surface it was handed. */
function recordingRunner(): {
  readonly runner: ModelStepRunner;
  readonly dispatches: ModelStepInput[];
} {
  const dispatches: ModelStepInput[] = [];
  return {
    dispatches,
    runner: {
      runModelStep: async (input) => {
        dispatches.push(input);
        return {
          uiMessages: [
            { id: 'asst-1', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] } as UIMessage,
          ],
          responseMessages: [],
          step: { toolCalls: [], toolResults: [] },
          finishReason: 'stop',
        };
      },
    },
  };
}

/**
 * A provider that refuses the first `refusals` requests as over its context
 * window, in the envelope `recovery-policy` actually reads, then answers.
 */
function overflowThenAnswer(refusals: number): {
  readonly runner: ModelStepRunner;
  readonly dispatches: ModelStepInput[];
} {
  const dispatches: ModelStepInput[] = [];
  let refused = 0;
  return {
    dispatches,
    runner: {
      runModelStep: async (input) => {
        dispatches.push(input);
        if (refused < refusals) {
          refused += 1;
          const cause = Object.assign(new Error('context window exceeded'), {
            data: { error: { code: 'context_length_exceeded' } },
          });
          throw new ModelDispatchError('pre_acceptance', 'context window exceeded', cause);
        }
        return {
          uiMessages: [
            { id: 'asst-1', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] } as UIMessage,
          ],
          responseMessages: [],
          step: { toolCalls: [], toolResults: [] },
          finishReason: 'stop',
        };
      },
    },
  };
}

/** An in-memory C-37 store that reports what it holds and when it was written. */
function memorySummaries(options: { readonly failWrites?: boolean } = {}): TranscriptSummaryPort & {
  readonly writes: WriteTranscriptSummaryInput[];
  readonly rows: Map<string, TranscriptSummaryRecord>;
} {
  const rows = new Map<string, TranscriptSummaryRecord>();
  const writes: WriteTranscriptSummaryInput[] = [];
  const keyOf = (key: { agentId: string; source: string; model: string }): string =>
    `${key.agentId}|${key.source}|${key.model}`;
  return {
    rows,
    writes,
    async read(key) {
      return ok(rows.get(keyOf(key)) ?? null);
    },
    async write(input) {
      if (options.failWrites) {
        return err({ kind: 'unavailable', message: 'the store went away mid-compaction' });
      }
      writes.push(input);
      rows.set(keyOf(input), {
        text: input.text,
        coversFromOrdinal: 0,
        coversToOrdinal: 10,
        algorithmVersion: input.algorithmVersion,
        epoch: input.epoch,
        epochAlgo: input.epochAlgo,
        createdAt: '2026-08-28T00:00:00.000Z',
        messagesAfterCoverage: 0,
      });
      return ok({ stored: true });
    },
  };
}

function buildPorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: overrides.history ?? {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: overrides.toolRegistry ?? { buildTools: async () => ({}) },
    timelineProjection: overrides.timelineProjection ?? {
      writeMessageTimeline: async () => ok(undefined),
    },
    modelStepRunner: overrides.modelStepRunner ?? recordingRunner().runner,
    providerDescriptor: overrides.providerDescriptor ?? {
      describe: async ({ modelId }) => ({
        providerId: 'anthropic',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: overrides.turnDurability ?? createInMemoryTurnDurability(),
    toolLifecycle: overrides.toolLifecycle ?? createInMemoryToolLifecycle(),
    runtimeMetadata: overrides.runtimeMetadata ?? { getRunId: () => 'run-1' },
    modelRouting: overrides.modelRouting ?? MODEL_ROUTING,
    cancellation: overrides.cancellation ?? {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: overrides.memoryRead ?? { recallDigest: async () => [], search: async () => [] },
    memoryWrite: overrides.memoryWrite ?? {
      upsert: async () => ok({ redaction: { applied: false, patterns: [] } }),
    },
    skillContext: overrides.skillContext ?? { loadAvailableSkillsContext: async () => null },
    agent: overrides.agent ?? { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: overrides.designSystem ?? { loadDesignSystem: async () => null },
    costMeter: overrides.costMeter ?? { recordModelUsage: async () => {} },
    artifactPromotion: overrides.artifactPromotion ?? {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: overrides.logger ?? { info: () => {}, warn: () => {}, error: () => {} },
    ...(overrides.transcriptSummaries
      ? { transcriptSummaries: overrides.transcriptSummaries }
      : {}),
    ...(overrides.historySummarizer ? { historySummarizer: overrides.historySummarizer } : {}),
  };
}

function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'msg-in-1',
    prompt: 'Hello',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
    ...overrides,
  };
}

// L2-4 interim (card v1.2): ordinary threshold compaction is OFF until L2-5, so
// the background-summary legs (J1, and J3's aborted task) are unreachable from a
// turn and are not driven here; the hooks themselves stay covered by
// `compaction-gate.test.ts`, and L2-5 restores these legs under its policy.
describe('ordinary compaction is off until L2-5 (L2-4 interim)', () => {
  it('crosses the threshold with a cached summary and a summarizer, and replaces nothing', async () => {
    const scheduler = new CompactionTaskScheduler();
    const summaries = memorySummaries();
    const summarize = vi.fn(async () => '## Current Work\n- CACHED SUMMARY');
    const history = heavyHistory();
    const portsWith = (runner: ModelStepRunner, runId: string): RunAgentTurnPorts =>
      buildPorts({
        history: { loadHistory: async () => history, loadInboundAttachments: async () => [] },
        modelStepRunner: runner,
        runtimeMetadata: { getRunId: () => runId },
        transcriptSummaries: summaries,
        historySummarizer: { summarize },
      });

    // A forced compaction leaves a valid cached summary for this key behind.
    await runAgentTurn(baseInput(), portsWith(overflowThenAnswer(1).runner, 'run-1'), {
      compactionScheduler: scheduler,
    });
    expect(summaries.writes).toHaveLength(1);
    expect(summarize).toHaveBeenCalledTimes(1);

    const runner = recordingRunner();
    const result = await runAgentTurn(
      baseInput({ inputMessageId: 'msg-in-2', agentRunId: 'run-2' }),
      portsWith(runner.runner, 'run-2'),
      { compactionScheduler: scheduler }
    );
    await scheduler.awaitSettled(THREAD_KEY);

    expect(result.ok).toBe(true);
    // No second dispatch, no write, and the cache is not served either.
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summaries.writes).toHaveLength(1);
    const dispatched = runner.dispatches[0]?.messages ?? [];
    // The whole history, byte for byte, then the new user message.
    expect(dispatched.slice(0, history.length)).toEqual(history);
    expect(dispatched).toHaveLength(history.length + 1);
    expect(JSON.stringify(dispatched)).not.toContain('UNTRUSTED_HISTORY_SUMMARY');
  });
});

describe('what survives (J2)', () => {
  it('carries earlier artifact references verbatim into the compacted surface', async () => {
    const scheduler = new CompactionTaskScheduler();
    const summaries = memorySummaries();
    const history = [...artifactTurns(), ...heavyHistory()];
    const summarizer: HistorySummarizerPort = {
      // A summary that mentions NEITHER the path nor the title — the case the
      // carried-forward tier exists for. Model prose cannot be relied on to
      // reproduce an exact path, so the references are extracted structurally.
      summarize: async () => '## Current Work\n- some work happened',
    };
    const ports = (runId: string, runner: ModelStepRunner): RunAgentTurnPorts =>
      buildPorts({
        history: { loadHistory: async () => history, loadInboundAttachments: async () => [] },
        modelStepRunner: runner,
        runtimeMetadata: { getRunId: () => runId },
        transcriptSummaries: summaries,
        historySummarizer: summarizer,
      });

    await runAgentTurn(baseInput(), ports('run-1', recordingRunner().runner), {
      compactionScheduler: scheduler,
    });
    await scheduler.awaitSettled(THREAD_KEY);

    const second = recordingRunner();
    await runAgentTurn(
      baseInput({ inputMessageId: 'msg-in-2', agentRunId: 'run-2' }),
      ports('run-2', second.runner),
      { compactionScheduler: scheduler }
    );

    const surface = JSON.stringify(second.dispatches[0]?.messages ?? []);
    expect(surface).toContain('/Users/sk/Reports/pricing-q3.csv');
    expect(surface).toContain('Q3 pricing');
  });

  it('replays instructions verbatim — the persona and the memory digest are not compressed', async () => {
    const scheduler = new CompactionTaskScheduler();
    const requests: string[] = [];
    const recallDigest = vi.fn(async () => [
      { kind: 'durable' as const, text: 'Saad prefers pnpm over npm.', pinnedByUser: true },
    ]);

    // A forced compaction: since L2-4 the provider overflow is the only one.
    const provider = overflowThenAnswer(1);
    await runAgentTurn(
      baseInput(),
      buildPorts({
        history: {
          loadHistory: async () => heavyHistory(),
          loadInboundAttachments: async () => [],
        },
        modelStepRunner: provider.runner,
        memoryRead: { recallDigest, search: async () => [] },
        transcriptSummaries: memorySummaries(),
        historySummarizer: {
          summarize: async (request) => {
            requests.push(request.instructions);
            return 'CHECKPOINT';
          },
        },
      }),
      { compactionScheduler: scheduler }
    );

    // Recalled ONCE per turn, by `prepareAgentTurn` — compaction never reads or
    // writes memory, so the digest is a fact about the store, not about the
    // surface, and no number of compactions can touch it.
    expect(recallDigest).toHaveBeenCalledTimes(1);
    // L2-3: the digest rides this turn's volatile block, on the NEWEST user
    // message, and the persona rides `instructions`, which the summarization
    // call replays byte-identically.
    expect(requests[0]).toBe(provider.dispatches[0]?.instructions);
    const newest = provider.dispatches[0]?.messages.at(-1);
    expect(newest?.role).toBe('user');
    expect(JSON.stringify(newest?.content)).toContain('Saad prefers pnpm over npm.');
  });
});

describe('crash mid-compaction leaves the thread valid (J3)', () => {
  it('a summary write that fails does not fail the turn or lose history', async () => {
    const scheduler = new CompactionTaskScheduler();
    // Forced by a provider overflow: since L2-4 the only compaction a turn runs.
    const runner = overflowThenAnswer(1);
    const history = heavyHistory();

    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        history: { loadHistory: async () => history, loadInboundAttachments: async () => [] },
        modelStepRunner: runner.runner,
        // The durable side is gone mid-compaction: the summary was produced and
        // the write refused.
        transcriptSummaries: memorySummaries({ failWrites: true }),
        historySummarizer: { summarize: async () => 'CHECKPOINT' },
      }),
      { compactionScheduler: scheduler }
    );
    await scheduler.awaitSettled(THREAD_KEY);

    expect(result.ok).toBe(true);
    expect(runner.dispatches[0]?.messages.length).toBeGreaterThan(0);
  });
});

describe('a provider context-length refusal becomes a smaller request (J1/J5)', () => {
  it('compacts and RETRIES, and the retry succeeds', async () => {
    const scheduler = new CompactionTaskScheduler();
    const provider = overflowThenAnswer(1);
    const summarizer = vi.fn(async () => '## Current Work\n- condensed');

    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        history: {
          loadHistory: async () => heavyHistory(),
          loadInboundAttachments: async () => [],
        },
        modelStepRunner: provider.runner,
        transcriptSummaries: memorySummaries(),
        historySummarizer: { summarize: summarizer },
      }),
      { compactionScheduler: scheduler, maxOverflowRetries: 1 }
    );

    expect(result.ok).toBe(true);
    expect(provider.dispatches).toHaveLength(2);
    // The overflow arm BLOCKS on purpose: the provider has already refused, so
    // there is no "proceed on the prune" left and a background task the turn
    // does not wait for would fail it a second later.
    expect(summarizer).toHaveBeenCalled();
    const before = provider.dispatches[0]?.messages ?? [];
    const after = provider.dispatches[1]?.messages ?? [];
    expect(JSON.stringify(after).length).toBeLessThan(JSON.stringify(before).length);
    expect(JSON.stringify(after)).toContain('UNTRUSTED_HISTORY_SUMMARY');
  });

  it('classifies the refusal from the provider’s own code, not from prose', async () => {
    // `context_length_exceeded` is on `recovery-policy`'s narrow allowlist; a
    // bare 400 with the same message is `invalid_request` and must NOT compact.
    const scheduler = new CompactionTaskScheduler();
    const summaries = memorySummaries();
    const summarizer = vi.fn(async () => 'CONDENSED');
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        // A history UNDER the threshold, so the only thing that could summarize
        // here is the overflow arm.
        history: {
          loadHistory: async () => heavyHistory(4),
          loadInboundAttachments: async () => [],
        },
        modelStepRunner: {
          runModelStep: async () => {
            const cause = Object.assign(new Error('context window exceeded'), {
              data: { error: { code: 'invalid_request_error' } },
              statusCode: 400,
            });
            throw new ModelDispatchError('pre_acceptance', 'bad request', cause);
          },
        },
        transcriptSummaries: summaries,
        historySummarizer: { summarize: summarizer },
      }),
      { compactionScheduler: scheduler, maxOverflowRetries: 1 }
    );

    expect(result.ok).toBe(false);
    // The refusal reads as `invalid_request`, so `compress` never fires and no
    // summarization was billed for a request that was never too long.
    expect(summarizer).not.toHaveBeenCalled();
    expect(summaries.writes).toHaveLength(0);
    scheduler.cancelAll();
  });
});
