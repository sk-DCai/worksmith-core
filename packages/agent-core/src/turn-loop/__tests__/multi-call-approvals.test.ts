// F-62 (live, 3/3 on distinct prompts): the model issues TWO gated tool calls
// in ONE model step — it does this readily, e.g. two read-only `git` commands it
// calls "independent". The SDK raises a `tool-approval-request` for EACH of
// them, but the turn loop's suspension is singular, so only the first ever
// became an answerable, durable question. The second call's approval id reached
// the durable stream and the stored assistant message while nothing was ever
// recorded for it; after the one real card was answered the resumed dispatch
// found a tool call with neither a result nor an approval response, and the run
// settled `outcome_unknown` — with an approved command already executed and its
// output shown to nobody.
//
// These tests drive the REAL `createAiSdkModelStepRunner` + `streamText` end to
// end, exactly like approved-write-replay.test.ts: the scripted W3 gate smoke
// emits its own suspension and therefore cannot see this surface at all.
import { uiMessageChunkSequenceSchema } from '@worksmith/protocol';
import {
  readUIMessageStream,
  simulateReadableStream,
  type ToolSet,
  tool,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import {
  createAiSdkModelStepRunner,
  type ToolApprovalQuery,
  type ToolApprovalStatusValue,
} from '../ai-sdk-model-step-runner.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts, SuspensionInfo } from '../types.js';

const MODEL_ID = 'test/model';
const STOP_REASON = { unified: 'stop' as const, raw: undefined };
const TOOL_REASON = { unified: 'tool-calls' as const, raw: undefined };

const STATUS_CALL_ID = 'call-shell-status';
const DIFF_CALL_ID = 'call-shell-diff';
const STATUS_INPUT = { command: 'git status --short' } as const;
const DIFF_INPUT = { command: 'git diff --stat' } as const;
const STATUS_STDOUT = ' M packages/agent-core/src/turn-loop/run-agent-turn.ts\n';
const DIFF_STDOUT = ' 1 file changed, 4 insertions(+)\n';
const FINAL_TEXT = 'Both commands are done.';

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

function toolCallChunks(toolCallId: string, toolName: string, input: unknown) {
  return [
    { type: 'tool-input-start' as const, id: toolCallId, toolName },
    { type: 'tool-input-delta' as const, id: toolCallId, delta: JSON.stringify(input) },
    { type: 'tool-input-end' as const, id: toolCallId },
    {
      type: 'tool-call' as const,
      toolCallId,
      toolName,
      input: JSON.stringify(input),
    },
  ];
}

/** One generation, two gated `shell.run` calls — the observed live shape. */
function twoGatedCallsStream() {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-1' },
        {
          type: 'text-delta' as const,
          id: 'text-1',
          delta: 'These two are independent, so I will run both.',
        },
        { type: 'text-end' as const, id: 'text-1' },
        ...toolCallChunks(STATUS_CALL_ID, 'shell.run', STATUS_INPUT),
        ...toolCallChunks(DIFF_CALL_ID, 'shell.run', DIFF_INPUT),
        { type: 'finish' as const, finishReason: TOOL_REASON, usage: usage() },
      ],
    }),
  };
}

function textStream(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-final' },
        { type: 'text-delta' as const, id: 'text-final', delta: text },
        { type: 'text-end' as const, id: 'text-final' },
        { type: 'finish' as const, finishReason: STOP_REASON, usage: usage() },
      ],
    }),
  };
}

/** A minimal read-only `shell.run` that records every command it actually ran. */
function createShellHarness() {
  const ran: string[] = [];
  const inputSchema = z.object({ command: z.string().min(1).max(4096) }).strict();
  const stdoutByCommand: Record<string, string> = {
    [STATUS_INPUT.command]: STATUS_STDOUT,
    [DIFF_INPUT.command]: DIFF_STDOUT,
  };
  const tools: ToolSet = {
    'shell.run': tool({
      description: 'Run an allowlisted read-only command.',
      inputSchema,
      async execute(input: z.infer<typeof inputSchema>) {
        ran.push(input.command);
        return {
          ok: true as const,
          exitCode: 0,
          stdout: stdoutByCommand[input.command] ?? '',
        };
      },
    }),
  };
  return { tools, ran };
}

/**
 * Mirrors RunGateRuntime.approvalStatusFor: resolution refs first (a resolved
 * call NEVER re-asks), then the ruleset verdict — `refused` is the hardline
 * deny that yields a typed refusal WITHOUT asking, everything else asks.
 */
function createGateStub() {
  const approved = new Set<string>();
  const denied = new Set<string>();
  const refused = new Set<string>();
  const asks: ToolApprovalQuery[] = [];
  const resolver = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> => {
    if (approved.has(query.toolCallId)) return 'approved';
    if (denied.has(query.toolCallId)) return 'denied';
    if (refused.has(query.toolCallId)) return 'denied';
    asks.push(query);
    return 'user-approval';
  };
  return { approved, denied, refused, asks, resolver };
}

function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Check the repository state.',
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
    ...overrides,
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

interface MultiCallRun {
  readonly durability: ReturnType<typeof createInMemoryTurnDurability>;
  readonly approvalResolution: ReturnType<typeof createInMemoryApprovalResolution>;
  readonly gate: ReturnType<typeof createGateStub>;
  readonly harness: ReturnType<typeof createShellHarness>;
  readonly ports: () => RunAgentTurnPorts;
}

function startMultiCallRun(): MultiCallRun {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const gate = createGateStub();
  const harness = createShellHarness();
  let generation = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generation += 1;
      return generation === 1 ? twoGatedCallsStream() : textStream(FINAL_TEXT);
    },
  });
  const stepRunner = createAiSdkModelStepRunner({
    resolveModel: () => model,
    toolApproval: gate.resolver,
  });
  const ports = () =>
    basePorts({
      modelStepRunner: stepRunner,
      turnDurability: durability,
      toolRegistry: { buildTools: async () => harness.tools },
      approvalResolution,
    });
  return { durability, approvalResolution, gate, harness, ports };
}

/** Every approval id the durable stream actually put to the user as a card. */
function cardedApprovalIds(chunks: readonly UIMessageChunk[]): readonly string[] {
  const ids: string[] = [];
  for (const chunk of chunks) {
    if (chunk.type !== 'tool-approval-request') continue;
    const record = chunk as unknown as { readonly isAutomatic?: unknown };
    if (record.isAutomatic === true) continue;
    ids.push(chunk.approvalId);
  }
  return ids;
}

/** Every approval the run ever made durably answerable, in suspension order. */
function durableSuspensions(run: MultiCallRun): readonly SuspensionInfo[] {
  const seen = new Map<string, SuspensionInfo>();
  for (const checkpoint of run.durability.checkpoints) {
    const suspension = checkpoint.terminalSuspension;
    if (suspension?.kind !== 'approval' || !suspension.approvalId) continue;
    seen.set(suspension.approvalId, suspension);
  }
  return [...seen.values()];
}

/** Replay the durable stream exactly as a reconnecting renderer would. */
async function replayDurableStream(run: MultiCallRun): Promise<UIMessage | undefined> {
  const chunks = run.durability.chunks.map((record) => record.chunk);
  const parsed = uiMessageChunkSequenceSchema.safeParse(chunks);
  expect(parsed.success, parsed.success ? undefined : JSON.stringify(parsed.error.issues)).toBe(
    true
  );
  let replayed: UIMessage | undefined;
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  for await (const message of readUIMessageStream({ stream })) replayed = message;
  return replayed;
}

/**
 * Answer every card the run raises, one dispatch at a time, exactly as the user
 * would: run, read the durable suspension, answer it, run again. Bounded so a
 * loop that never settles fails loudly instead of hanging.
 */
async function driveToSettlement(
  run: MultiCallRun,
  decide: (suspension: SuspensionInfo) => boolean,
  maxSteps?: number
): Promise<Awaited<ReturnType<typeof runAgentTurn>>> {
  let result = await runAgentTurn(baseInput(), run.ports(), { maxSteps });
  for (let round = 0; round < 6; round += 1) {
    if (!result.ok) return result;
    if (result.value.cancelled || !result.value.suspended) return result;
    const suspension = result.value.suspension;
    if (suspension.kind !== 'approval' || !suspension.approvalId) return result;
    const approved = decide(suspension);
    run.approvalResolution.setResolution({
      resolutionId: `resolution-${suspension.approvalId}`,
      approvalId: suspension.approvalId,
      toolCallId: suspension.toolCallId,
      approved,
    });
    if (approved) run.gate.approved.add(suspension.toolCallId);
    else run.gate.denied.add(suspension.toolCallId);
    result = await runAgentTurn(baseInput(), run.ports());
  }
  throw new Error('run never settled after six approval rounds');
}

describe('two gated tool calls in one model step (F-62)', () => {
  it.each([1, 2])('settles sibling approvals within a %s model-step budget', async (maxSteps) => {
    const run = startMultiCallRun();
    const settled = await driveToSettlement(run, () => true, maxSteps);
    expect([...run.harness.ran].sort()).toEqual([STATUS_INPUT.command, DIFF_INPUT.command].sort());
    expect(durableSuspensions(run)).toHaveLength(2);
    const checkpoint = run.durability.checkpoints.at(-1);
    // The legacy deferred-sibling checkpoint is {}, never a provider step.
    expect(checkpoint?.steps).toContainEqual({});
    if (maxSteps === 1) {
      expect(settled).toMatchObject({ ok: false, error: { kind: 'step_limit_exceeded' } });
      // RT-3: the limit's last step commits without a terminal error, so the
      // job can be continued from it.
      expect(checkpoint).toMatchObject({ stepIndex: 3 });
      expect(checkpoint?.terminalError).toBeUndefined();
      expect(JSON.stringify(checkpoint?.messages)).not.toContain(FINAL_TEXT);
    } else {
      expect(settled).toMatchObject({ ok: true });
      expect(checkpoint).toMatchObject({ stepIndex: 4, terminalFinishReason: 'stop' });
      expect(JSON.stringify(checkpoint?.messages)).toContain(FINAL_TEXT);
    }
    await runAgentTurn(baseInput(), run.ports());
    expect(run.harness.ran).toHaveLength(2);
  });

  it('asks every card it raises, one durable suspension at a time', async () => {
    const run = startMultiCallRun();
    const first = await runAgentTurn(baseInput(), run.ports());
    expect(first.ok).toBe(true);
    // The SDK raises a card per gated call, so the transcript carries two.
    const carded = cardedApprovalIds(run.durability.chunks.map((record) => record.chunk));
    expect(carded).toHaveLength(2);
    // Only the first is the question in front of the user right now.
    expect(durableSuspensions(run).map((suspension) => suspension.approvalId)).toEqual([carded[0]]);

    await driveToSettlement(run, () => true);
    // …and by the time the run settles, EVERY carded id has been a durable
    // suspension the user was actually asked and could actually answer. None
    // reaches the transcript as a question the run can never be resolved on.
    expect(durableSuspensions(run).map((suspension) => suspension.approvalId)).toEqual([...carded]);
    // The second card is the SAME approval identity the first step streamed —
    // a fresh id would orphan the tool part the renderer already drew.
    expect(new Set(carded).size).toBe(2);
  });

  it('settles both approved calls: real outputs, no outcome_unknown', async () => {
    const run = startMultiCallRun();
    const settled = await driveToSettlement(run, () => true);

    expect(settled.ok, settled.ok ? undefined : JSON.stringify(settled.error)).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.cancelled).toBe(false);
    if (settled.value.cancelled) return;
    expect(settled.value.suspended).toBeUndefined();

    // Both approved commands ran exactly once, and both outputs are in the
    // durable transcript — the approved command that "ran but was shown only
    // the failure line" is exactly what must never happen again.
    expect([...run.harness.ran].sort()).toEqual([STATUS_INPUT.command, DIFF_INPUT.command].sort());
    const finalCheckpoint = run.durability.checkpoints.at(-1);
    expect(finalCheckpoint?.terminalFinishReason).toBe('stop');
    expect(finalCheckpoint?.terminalError).toBeUndefined();
    const finalMessages = JSON.stringify(finalCheckpoint?.messages);
    expect(finalMessages).toContain(STATUS_STDOUT.trim());
    expect(finalMessages).toContain(DIFF_STDOUT.trim());

    // The settle-time transcript copies the checkpoint's uiMessages, and the
    // durable stream is what a reconnecting renderer replays: both must show
    // both calls resolved.
    //
    // D-63 CHANGED THE SHAPE THIS ASSERTS, not its substance. The turn used to
    // be ONE assistant message: the resumed dispatch continued the suspended
    // message and its closing sentence was appended to it. A turn is now the
    // conversation it reads as — the message that asked for permission, with
    // both calls resolved on it, and the message the model wrote once it had
    // permission. Nothing about the two calls is weaker: both are still
    // `output-available` on the message that made them, and the replay of the
    // durable stream still carries both.
    expect(finalCheckpoint?.uiMessages).toHaveLength(2);
    const asking = finalCheckpoint?.uiMessages.at(-2);
    const answering = finalCheckpoint?.uiMessages.at(-1);
    for (const message of [asking, await replayDurableStream(run)]) {
      expect(message).toMatchObject({
        role: 'assistant',
        parts: expect.arrayContaining([
          expect.objectContaining({ toolCallId: STATUS_CALL_ID, state: 'output-available' }),
          expect.objectContaining({ toolCallId: DIFF_CALL_ID, state: 'output-available' }),
        ]),
      });
    }
    // Only what the resumed dispatch produced: its own step marker and its own
    // words. None of the suspended message's parts are copied into it.
    expect(answering).toMatchObject({
      role: 'assistant',
      parts: [
        expect.objectContaining({ type: 'step-start' }),
        expect.objectContaining({ type: 'text', text: FINAL_TEXT }),
      ],
    });
    // Two messages means two identities — a post-resume message under the
    // suspended one's id would merge back into it at the transcript's append key.
    expect(asking?.id).not.toBe(answering?.id);
    // And the LIVE stream cut in the same place the checkpoint did: the durable
    // chunk ledger opens both messages, under the same two ids, so a viewer
    // watching the resume and a viewer opening the task cold see one
    // conversation rather than two different ones.
    expect(
      run.durability.chunks.flatMap((record) =>
        record.chunk.type === 'start' && typeof record.chunk.messageId === 'string'
          ? [record.chunk.messageId]
          : []
      )
    ).toEqual([asking?.id, answering?.id]);
  });

  it('surfaces a refused sibling instead of swallowing it', async () => {
    const run = startMultiCallRun();
    // The ruleset refuses the second call outright; the first is a real card.
    run.gate.refused.add(DIFF_CALL_ID);
    const settled = await driveToSettlement(run, () => true);

    expect(settled.ok, settled.ok ? undefined : JSON.stringify(settled.error)).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.cancelled).toBe(false);
    if (settled.value.cancelled) return;
    expect(settled.value.suspended).toBeUndefined();

    // The approved call ran; the refused one never did…
    expect(run.harness.ran).toEqual([STATUS_INPUT.command]);
    const finalCheckpoint = run.durability.checkpoints.at(-1);
    expect(finalCheckpoint?.terminalFinishReason).toBe('stop');
    // …and the refusal is IN the durable record rather than swallowed.
    expect(JSON.stringify(finalCheckpoint?.messages)).toContain('execution-denied');
    // The refused sibling answered its own automatic approval inside the step,
    // which used to clear the run's single "an approval is pending" flag and let
    // `finish-step` close the durable step while a real card was still open.
    const replayed = await replayDurableStream(run);
    expect(replayed).toMatchObject({
      role: 'assistant',
      parts: expect.arrayContaining([
        expect.objectContaining({ toolCallId: STATUS_CALL_ID, state: 'output-available' }),
        expect.objectContaining({ toolCallId: DIFF_CALL_ID }),
      ]),
    });
  });
});
