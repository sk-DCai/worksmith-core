// The capability-epoch gate (plan §3.2-5; transcript RFC C-38) and the
// overflow arm's anti-loop invariant (§3.2-6b), both driven through the REAL
// `runAgentTurn` rather than the units underneath it.
//
// WHY THROUGH THE LOOP. "Rebuilt once on change" and "a non-shrinking
// compaction does not loop" are claims about a SEQUENCE of turns and a sequence
// of dispatches. A unit test of the tracker proves the hash is stable; only the
// loop proves the stamp reaches the message and the retry does not fire.

import { type ModelMessage, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TranscriptAssistantMessage } from '../../projection/transcript-projection.js';
import type { TranscriptSummaryPort } from '../../projection/transcript-summary-port.js';
import { ok } from '../../shared/result.js';
import {
  CAPABILITY_EPOCH_ALGORITHM_VERSION,
  capabilityEpochMatches,
  computeCapabilityEpoch,
  createCapabilityEpochTracker,
} from '../capability-epoch.js';
import type { HistorySummarizerPort } from '../history-summarizer.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepRunner,
  RunAgentTurnInput,
  RunAgentTurnPorts,
  ToolRegistry,
} from '../types.js';

const MODEL_ID = 'anthropic/claude-haiku-4-5-20251001';

const MODEL_ROUTING = {
  defaultModelByTask: { chat: MODEL_ID, plan: MODEL_ID, summary: MODEL_ID, tool_assist: MODEL_ID },
  candidateModelIds: [],
  capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
} as const;

function toolRegistry(names: readonly string[]): ToolRegistry {
  return {
    buildTools: async () =>
      Object.fromEntries(
        names.map((name) => [
          name,
          tool({
            description: `noop ${name}`,
            inputSchema: z.object({}).strict(),
            execute: async () => ({ ok: true }),
          }),
        ])
      ),
  };
}

function answeringRunner(): ModelStepRunner {
  return {
    runModelStep: async () => ({
      uiMessages: [
        { id: 'asst-1', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] } as UIMessage,
      ],
      responseMessages: [],
      step: { toolCalls: [], toolResults: [] },
      finishReason: 'stop',
    }),
  };
}

/**
 * A provider that refuses every request as over its context window, in the
 * envelope shape `recovery-policy` actually reads (`data.error.code`), so the
 * failure classifies as `context_overflow` → `compress` for real rather than by
 * a test-only shortcut.
 */
function overflowingRunner(counter: { count: number }): ModelStepRunner {
  return {
    runModelStep: async () => {
      counter.count += 1;
      const cause = Object.assign(new Error('context window exceeded'), {
        data: { error: { code: 'context_length_exceeded' } },
      });
      throw new ModelDispatchError('pre_acceptance', 'context window exceeded', cause);
    },
  };
}

function buildPorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: overrides.history ?? {
      loadHistory: async () => [],
      loadInboundAttachments: async () => [],
    },
    toolRegistry: overrides.toolRegistry ?? toolRegistry([]),
    timelineProjection: overrides.timelineProjection ?? {
      writeMessageTimeline: async () => ok(undefined),
    },
    modelStepRunner: overrides.modelStepRunner ?? answeringRunner(),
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
    ...(overrides.transcriptProjection
      ? { transcriptProjection: overrides.transcriptProjection }
      : {}),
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

/** Collects the C-38 stamp every assistant message reached the transcript with. */
function recordingProjection(): {
  readonly port: NonNullable<RunAgentTurnPorts['transcriptProjection']>;
  readonly stamps: Array<TranscriptAssistantMessage['provenance']>;
} {
  const stamps: Array<TranscriptAssistantMessage['provenance']> = [];
  return {
    stamps,
    port: {
      async writeAssistantMessage(message) {
        stamps.push(message.provenance);
        return ok(undefined);
      },
    },
  };
}

const EPOCH_INPUT = {
  persona: 'Answer like an analyst.',
  title: 'Atlas',
  description: null,
  toolRoster: ['fs.read'],
  toolDefinitionHash: 'sha256:tools',
  skillIndex: null,
  rulesText: null,
} as const;

describe('the epoch input set is exactly what the prompt renders (§3.2-5)', () => {
  it('moves when the persona, the title, the roster, the skills or the rules move', async () => {
    const base = await computeCapabilityEpoch(EPOCH_INPUT);
    for (const changed of [
      { ...EPOCH_INPUT, persona: 'Answer like a lawyer.' },
      { ...EPOCH_INPUT, title: 'Borealis' },
      { ...EPOCH_INPUT, description: 'A research agent.' },
      { ...EPOCH_INPUT, toolRoster: ['fs.read', 'fs.write'] },
      { ...EPOCH_INPUT, toolDefinitionHash: 'sha256:other' },
      { ...EPOCH_INPUT, skillIndex: 'Available skills:\n- demo' },
      { ...EPOCH_INPUT, rulesText: 'Spacing is a 4px grid.' },
    ]) {
      expect((await computeCapabilityEpoch(changed)).epoch).not.toBe(base.epoch);
    }
  });

  it('does not move when only the ORDER of the roster changes', async () => {
    const sorted = await computeCapabilityEpoch({
      ...EPOCH_INPUT,
      toolRoster: ['a.one', 'b.two', 'c.three'],
    });
    const shuffled = await computeCapabilityEpoch({
      ...EPOCH_INPUT,
      toolRoster: ['c.three', 'a.one', 'b.two'],
    });
    expect(shuffled.epoch).toBe(sorted.epoch);
  });

  it('carries the algorithm version, so widening the input set is announced', async () => {
    const epoch = await computeCapabilityEpoch(EPOCH_INPUT);
    expect(epoch.epochAlgo).toBe(CAPABILITY_EPOCH_ALGORITHM_VERSION);
    expect(capabilityEpochMatches(epoch, epoch)).toBe(true);
    expect(
      capabilityEpochMatches(epoch, { epoch: epoch.epoch, epochAlgo: epoch.epochAlgo + 1 })
    ).toBe(false);
    // Fails closed: an unstamped record is never treated as a match.
    expect(capabilityEpochMatches(epoch, null)).toBe(false);
    expect(capabilityEpochMatches(epoch, { epoch: epoch.epoch, epochAlgo: null })).toBe(false);
  });

  it('rebuilds exactly once per change, not once per turn', async () => {
    const tracker = createCapabilityEpochTracker();
    const rebuilds: boolean[] = [];
    for (const input of [
      EPOCH_INPUT,
      EPOCH_INPUT,
      EPOCH_INPUT,
      { ...EPOCH_INPUT, toolRoster: ['fs.read', 'fs.write'] },
      { ...EPOCH_INPUT, toolRoster: ['fs.read', 'fs.write'] },
      { ...EPOCH_INPUT, toolRoster: ['fs.read', 'fs.write'] },
    ]) {
      rebuilds.push((await tracker.resolve('agent:atlas', input)).rebuilt);
    }
    // The first sighting IS a construction; after that, one rebuild per change.
    expect(rebuilds).toEqual([true, false, false, true, false, false]);
  });

  it('tracks conversations independently', async () => {
    const tracker = createCapabilityEpochTracker();
    await tracker.resolve('agent:atlas', EPOCH_INPUT);
    const other = await tracker.resolve('agent:borealis', EPOCH_INPUT);
    expect(other.rebuilt).toBe(true);
    expect(other.epoch).toBe((await tracker.resolve('agent:atlas', EPOCH_INPUT)).epoch);
  });
});

describe('C-38 — the stamp reaches the transcript, and moves exactly once', () => {
  it('stamps every assistant message, and one capability change rebuilds it once', async () => {
    const tracker = createCapabilityEpochTracker();
    const projection = recordingProjection();
    const runTurn = async (tools: readonly string[], runId: string) =>
      runAgentTurn(
        baseInput({ agentRunId: runId, inputMessageId: `msg-${runId}` }),
        buildPorts({
          toolRegistry: toolRegistry(tools),
          transcriptProjection: projection.port,
          runtimeMetadata: { getRunId: () => runId },
        }),
        { capabilityEpochTracker: tracker }
      );

    expect((await runTurn(['fs.read'], 'run-1')).ok).toBe(true);
    expect((await runTurn(['fs.read'], 'run-2')).ok).toBe(true);
    // The agent gains a tool: the capability surface the prompt renders moved.
    expect((await runTurn(['fs.read', 'fs.write'], 'run-3')).ok).toBe(true);
    expect((await runTurn(['fs.read', 'fs.write'], 'run-4')).ok).toBe(true);

    expect(projection.stamps).toHaveLength(4);
    for (const stamp of projection.stamps) {
      expect(stamp?.epochAlgo).toBe(CAPABILITY_EPOCH_ALGORITHM_VERSION);
      expect(typeof stamp?.epoch).toBe('string');
    }
    const distinct = new Set(projection.stamps.map((stamp) => stamp?.epoch));
    // EXACTLY ONE rebuild: two values across four turns, not four.
    expect(distinct.size).toBe(2);
    expect(projection.stamps[0]?.epoch).toBe(projection.stamps[1]?.epoch);
    expect(projection.stamps[2]?.epoch).toBe(projection.stamps[3]?.epoch);
    expect(projection.stamps[1]?.epoch).not.toBe(projection.stamps[2]?.epoch);
  });

  it('does NOT move when something outside the input set changes', async () => {
    const tracker = createCapabilityEpochTracker();
    const projection = recordingProjection();
    // A different task, a different run, a different question — none of which
    // the prompt's capability surface depends on.
    for (const [index, prompt] of ['first', 'second', 'third'].entries()) {
      const runId = `run-${index}`;
      const result = await runAgentTurn(
        baseInput({
          agentRunId: runId,
          inputMessageId: `msg-${runId}`,
          prompt,
          taskId: `task-${index}`,
        }),
        buildPorts({
          toolRegistry: toolRegistry(['fs.read']),
          transcriptProjection: projection.port,
          runtimeMetadata: { getRunId: () => runId },
        }),
        { capabilityEpochTracker: tracker }
      );
      expect(result.ok).toBe(true);
    }
    expect(new Set(projection.stamps.map((stamp) => stamp?.epoch)).size).toBe(1);
  });

  /**
   * P12, through the real loop. The system prompt now states the current date
   * and time, which changes every turn by construction — the one input that
   * could not be "left alone" by a careful author. A resume that crosses a
   * minute boundary must still land on the epoch it was suspended under, or the
   * summary cache it was built against becomes unservable for no reason at all.
   */
  it('does NOT move when the only thing that changed is the clock', async () => {
    const tracker = createCapabilityEpochTracker();
    const projection = recordingProjection();
    const start = Date.parse('2026-09-14T15:32:00Z');
    // The same turn, the same agent, the same tools: a minute later, and a day
    // later.
    for (const [index, nowMs] of [start, start + 60_000, start + 86_400_000].entries()) {
      const runId = `run-${index}`;
      const result = await runAgentTurn(
        baseInput({ agentRunId: runId, inputMessageId: `msg-${runId}` }),
        buildPorts({
          toolRegistry: toolRegistry(['fs.read']),
          transcriptProjection: projection.port,
          runtimeMetadata: { getRunId: () => runId },
        }),
        { capabilityEpochTracker: tracker, now: () => nowMs }
      );
      expect(result.ok).toBe(true);
    }
    expect(projection.stamps).toHaveLength(3);
    expect(new Set(projection.stamps.map((stamp) => stamp?.epoch)).size).toBe(1);
  });
});

describe('§3.2-6b — a non-shrinking compaction does not loop', () => {
  const summaries: TranscriptSummaryPort = {
    read: async () => ok(null),
    write: async () => ok({ stored: true }),
  };

  /** A history heavy enough that the overflow pass has a region to condense. */
  const heavyHistory = (): readonly ModelMessage[] =>
    Array.from({ length: 400 }, (_unused, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `turn ${index} `.repeat(20),
    })) as ModelMessage[];

  it('refuses to retry an overflow the compaction could not shrink', async () => {
    const dispatches = { count: 0 };
    // No summarizer and an empty history: the overflow pass has nothing to
    // remove, so `replaceGeneration` cannot move and the retry is unauthorized.
    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        modelStepRunner: overflowingRunner(dispatches),
        transcriptSummaries: summaries,
      })
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('model_stream_failed');
    // ONE dispatch. Not two, not `maxOverflowRetries + 1` — the request never
    // got smaller, so sending it again could only bill for the same refusal.
    expect(dispatches.count).toBe(1);
  });

  it('retries once when the compaction provably shrank the surface, then gives up', async () => {
    const dispatches = { count: 0 };
    const summarizer: HistorySummarizerPort = { summarize: async () => 'CONDENSED' };

    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        history: {
          loadHistory: async () => heavyHistory(),
          loadInboundAttachments: async () => [],
        },
        modelStepRunner: overflowingRunner(dispatches),
        transcriptSummaries: summaries,
        historySummarizer: summarizer,
      }),
      { maxOverflowRetries: 1 }
    );

    expect(result.ok).toBe(false);
    // The first refusal shrank the surface and earned exactly one retry; the
    // second refusal found nothing left to remove, so it stopped. Bounded, and
    // bounded by the shrink signal rather than by a timer.
    expect(dispatches.count).toBe(2);
  });

  /**
   * THE ORDER OF THE TWO GUARDS, pinned.
   *
   * `run-agent-turn.ts` states it in prose — "which is why this arm sits AHEAD
   * of the attempt-exhaustion check below rather than behind it. A step whose
   * dispatch budget is spent can still be worth sending once more if the
   * request itself got smaller" — and nothing tested it: moving
   * `if (dispatch + 1 >= maxAttempts.value) return err(…)` above the compress
   * arm survived the whole suite, and quietly turned "make it smaller and send
   * it" into "give up" for every overflow on a last attempt. Which, with the
   * shipped attempt budget, is the second one.
   */
  it('compresses an overflow that lands on the LAST permitted attempt', async () => {
    const dispatches = { count: 0 };
    const summarizer: HistorySummarizerPort = { summarize: async () => 'CONDENSED' };

    const result = await runAgentTurn(
      baseInput(),
      buildPorts({
        history: {
          loadHistory: async () => heavyHistory(),
          loadInboundAttachments: async () => [],
        },
        modelStepRunner: overflowingRunner(dispatches),
        transcriptSummaries: summaries,
        historySummarizer: summarizer,
      }),
      // ONE dispatch attempt: the very first refusal is already at the budget.
      { maxModelAttempts: 1, maxOverflowRetries: 1 }
    );

    expect(result.ok).toBe(false);
    // TWO dispatches, not one. The compressed retry is a DIFFERENT request —
    // it has its own budget (`maxOverflowRetries`) — so an exhausted attempt
    // budget must not swallow it.
    expect(dispatches.count).toBe(2);
  });
});
