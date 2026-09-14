// The approval-resume half of the ask_user turn yield, driven through the REAL
// `createAiSdkModelStepRunner` + `streamText` (the loop's fake-runner suites
// cannot express this surface: the SDK re-executes an approved call ATTRIBUTED
// TO PRIOR HISTORY, so the resumed step's own toolCalls/toolResults are empty
// and the live yield predicate never fires).
//
// The defect these tests pin: with `user.ask` set to ask (a supported config,
// and the doom-loop override can force it), `ask_user` suspends at the gate;
// on approval the SDK's resume flow re-executes the call and then dispatches a
// FRESH provider generation on top of the card — follow-up prose buries the
// question (and flips the OS notification to `turn-complete`), while an
// obediently empty follow-up trips the empty-response guard and settles the
// run FAILED with the question part never reaching the projected transcript.
// The same hole reaches the DEFAULT config through a mixed step: ask_user
// settled live beside a gated companion, companion approved, resume dispatches
// the burying generation. The fix: the runner suppresses the resume's provider
// generation (turn-yield.ts's `resumeYieldsTurnToUser`), and the loop
// classifies the resulting empty `stop` step yield-terminal.
//
// The LIVE half is pinned here too, against the same real runner, because the
// loop's fake-runner pins write no chunks and so could not see what the first
// landing missed: the SDK's `finish(tool-calls)` is normalized away, nothing
// followed it, and the durable terminal was refused (S1 on both providers —
// every question run parked `outcome_unknown`, no card). The runner now seals
// the yielded message with a `finish(stop)`; the in-memory durability mirrors
// the store's lifecycle invariant so a missing seal fails HERE, not on main.

import { type TranscriptInteractivePart, uiMessageChunkSequenceSchema } from '@worksmith/protocol';
import { simulateReadableStream, type ToolSet, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { buildAskUserTools } from '../../tools/ask-user/ask-user-tools.js';
import {
  createAiSdkModelStepRunner,
  type ToolApprovalQuery,
  type ToolApprovalStatusValue,
} from '../ai-sdk-model-step-runner.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const ASK_INPUT = {
  prompt: 'Which report first?',
  options: [{ label: 'Expenses' }, { label: 'Travel' }],
} as const;
const WRITE_INPUT = {
  path: '/Users/tester/Documents/reports/expenses.csv',
  contents: 'month,total\nJanuary,1250.75\n',
} as const;

const STOP_REASON = { unified: 'stop' as const, raw: undefined };
const TOOL_REASON = { unified: 'tool-calls' as const, raw: undefined };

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
    { type: 'tool-call' as const, toolCallId, toolName, input: JSON.stringify(input) },
  ];
}

/** Generation 1: the model asks its question (optionally calling a companion first). */
function questionStream(options: { readonly withCompanionWrite?: boolean } = {}) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...(options.withCompanionWrite
          ? toolCallChunks('call-write-1', 'fs.write', WRITE_INPUT)
          : []),
        ...toolCallChunks('call-ask-1', 'ask_user', ASK_INPUT),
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

function createWriteHarness() {
  const written: Array<{ readonly path: string; readonly contents: string }> = [];
  const inputSchema = z
    .object({ path: z.string().min(1).max(4096), contents: z.string() })
    .strict();
  const tools: ToolSet = {
    'fs.write': tool({
      description: 'Save a file. Provide an absolute path.',
      inputSchema,
      async execute(input: z.infer<typeof inputSchema>) {
        written.push({ path: input.path, contents: input.contents });
        return { ok: true as const, path: input.path, created: true };
      },
    }),
  };
  return { tools, written };
}

/**
 * The gate: resolution refs first (a resolved call never re-asks), then a
 * per-tool-name policy — the shape RunGateRuntime hands the runner when
 * `user.ask` is set to ask, or when only the companion is gated.
 */
function createGateStub(policy: Readonly<Record<string, ToolApprovalStatusValue>>) {
  const approved = new Set<string>();
  const denied = new Set<string>();
  const resolver = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> => {
    if (approved.has(query.toolCallId)) return 'approved';
    if (denied.has(query.toolCallId)) return 'denied';
    return policy[query.toolName] ?? 'not-applicable';
  };
  return { approved, denied, resolver };
}

interface ProjectedRow {
  readonly messageId: string;
  readonly seq: number;
  readonly parts: readonly TranscriptInteractivePart[];
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Sort my reports.',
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

/** Drive the real SDK to the durable approval suspension around ask_user. */
async function suspendQuestionRun(options: {
  readonly gate: ReturnType<typeof createGateStub>;
  readonly withCompanionWrite?: boolean;
  readonly followUpText?: string;
  readonly maxSteps?: number;
  /** Make the REPLAYED `ask_user` execute throw (the gate suspends before the first execute). */
  readonly askUserReplayFails?: boolean;
}) {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const harness = createWriteHarness();
  const projected: ProjectedRow[] = [];
  let generation = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generation += 1;
      if (generation === 1) {
        return questionStream({ withCompanionWrite: options.withCompanionWrite ?? false });
      }
      if (options.followUpText === undefined) {
        throw new Error(`provider dispatched generation ${generation} after a yielding resume`);
      }
      return textStream(options.followUpText);
    },
  });
  const stepRunner = createAiSdkModelStepRunner({
    resolveModel: () => model,
    toolApproval: options.gate.resolver,
  });
  const ports = () =>
    basePorts({
      modelStepRunner: stepRunner,
      turnDurability: durability,
      toolRegistry: {
        buildTools: async () => {
          const askTools = buildAskUserTools();
          const askUser = askTools.ask_user;
          if (!options.askUserReplayFails || askUser === undefined) {
            return { ...harness.tools, ...askTools };
          }
          return {
            ...harness.tools,
            ask_user: {
              ...askUser,
              execute: async () => {
                throw new Error('card renderer unavailable');
              },
            },
          };
        },
      },
      approvalResolution,
      transcriptProjection: {
        writeAssistantMessage: async (input) => {
          projected.push({
            messageId: input.messageId,
            seq: input.seq,
            parts: input.parts ?? [],
          });
          return ok(undefined);
        },
      },
    });

  const suspendedResult = await runAgentTurn(baseInput(), ports(), { maxSteps: options.maxSteps });
  expect(
    suspendedResult.ok && !suspendedResult.value.cancelled && suspendedResult.value.suspended
  ).toBe(true);
  const suspension = durability.checkpoints.at(-1)?.terminalSuspension;
  if (suspension?.kind !== 'approval' || !suspension.approvalId) {
    throw new Error('expected a durable approval suspension');
  }
  return {
    durability,
    approvalResolution,
    harness,
    projected,
    ports,
    generationCount: () => generation,
    approvalId: suspension.approvalId,
    toolCallId: suspension.toolCallId,
    suspendedToolName: suspension.toolName,
  };
}

const questionParts = (rows: readonly ProjectedRow[]) =>
  rows.map((row) => row.parts.some((part) => part.type === 'question'));

describe('ask_user turn yield across the real SDK live surface', () => {
  it.each([
    { maxSteps: 1, withRefusedSibling: false },
    { maxSteps: 1, withRefusedSibling: true },
    { maxSteps: 2, withRefusedSibling: true },
  ])('seals a live question with budget $maxSteps and refused sibling $withRefusedSibling', async ({
    maxSteps,
    withRefusedSibling,
  }) => {
    const durability = createInMemoryTurnDurability();
    const harness = createWriteHarness();
    let generations = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        generations += 1;
        if (generations > 1) throw new Error('unwanted post-question provider request');
        return questionStream({ withCompanionWrite: withRefusedSibling });
      },
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: createAiSdkModelStepRunner({
          resolveModel: () => model,
          toolApproval: createGateStub({ 'fs.write': 'denied' }).resolver,
        }),
        turnDurability: durability,
        toolRegistry: { buildTools: async () => ({ ...harness.tools, ...buildAskUserTools() }) },
      }),
      { maxSteps }
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(generations).toBe(1);
    expect(harness.written).toHaveLength(0);
    expect(durability.checkpoints.at(-1)).toMatchObject({ terminalFinishReason: 'stop' });
    expect(durability.chunks.at(-1)?.chunk).toEqual({ type: 'finish', finishReason: 'stop' });
    expect(
      uiMessageChunkSequenceSchema.safeParse(durability.chunks.map(({ chunk }) => chunk)).success
    ).toBe(true);
  });
  it('a live ask_user completes the run with its message sealed and ZERO further generations', async () => {
    // DEFAULT config: nothing gated, the question executes inside the step.
    const durability = createInMemoryTurnDurability();
    const projected: ProjectedRow[] = [];
    let generation = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        generation += 1;
        if (generation === 1) return questionStream();
        throw new Error(`provider dispatched generation ${generation} after a live yield`);
      },
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: createAiSdkModelStepRunner({
          resolveModel: () => model,
          toolApproval: createGateStub({}).resolver,
        }),
        turnDurability: durability,
        toolRegistry: { buildTools: async () => buildAskUserTools() },
        transcriptProjection: {
          writeAssistantMessage: async (input) => {
            projected.push({
              messageId: input.messageId,
              seq: input.seq,
              parts: input.parts ?? [],
            });
            return ok(undefined);
          },
        },
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.cancelled).toBe(false);
    if (result.value.cancelled) return;
    expect(result.value.suspended).toBeUndefined();
    expect(generation).toBe(1);

    const terminal = durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(terminal?.terminalError).toBeUndefined();
    expect(questionParts(projected).at(-1)).toBe(true);

    // THE SEAL. A tool step's own `finish(tool-calls)` never reaches the
    // durable stream; with no next step, the runner must close the message
    // itself, or the store refuses the terminal envelope the checkpoint above
    // asks for. The sequence schema demands a terminal chunk, and it must be
    // the `stop` the checkpoint recorded.
    const chunks = durability.chunks.map((record) => record.chunk);
    expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' });
    const sequence = uiMessageChunkSequenceSchema.safeParse(chunks);
    expect(
      sequence.success,
      sequence.success ? undefined : JSON.stringify(sequence.error.issues)
    ).toBe(true);
  });
});

describe('ask_user turn yield across the real SDK approval-resume surface', () => {
  it.each([
    1, 2,
  ])('approving a gated ask_user yields within a %s model-step budget', async (maxSteps) => {
    // `user.ask` set to ask: the question itself is gated.
    const gate = createGateStub({ ask_user: 'user-approval' });
    const run = await suspendQuestionRun({ gate, maxSteps });
    expect(run.suspendedToolName).toBe('ask_user');

    run.approvalResolution.setResolution({
      resolutionId: 'resolution-ask-approve',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.cancelled).toBe(false);
    if (resumed.value.cancelled) return;
    expect(resumed.value.suspended).toBeUndefined();

    // The provider was NEVER dispatched again: the resume executed the
    // approved call through the SDK's replay and yielded. (The mock throws on
    // generation 2, so a dispatched follow-up fails this test twice over.)
    expect(run.generationCount()).toBe(1);

    // Terminal exactly like the live yield: complete, nothing failed — the
    // empty-response guard saw nothing to trip on.
    const terminal = run.durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(terminal?.terminalError).toBeUndefined();
    expect(run.durability.chunks.at(-1)?.chunk).toMatchObject({
      type: 'finish',
      finishReason: 'stop',
    });

    // The card settled into the resumed message and is the run's LAST
    // projected transcript row — the exact premise run-notifications reads to
    // classify the settled run as a `question` instead of `turn-complete`.
    expect(run.projected.length).toBeGreaterThan(0);
    const flags = questionParts(run.projected);
    expect(flags.at(-1)).toBe(true);
    expect(flags.slice(0, -1).every((flag) => flag === false)).toBe(true);

    // The suppressed resume still leaves a structurally valid durable stream.
    const sequence = uiMessageChunkSequenceSchema.safeParse(
      run.durability.chunks.map((record) => record.chunk)
    );
    expect(
      sequence.success,
      sequence.success ? undefined : JSON.stringify(sequence.error.issues)
    ).toBe(true);
  });

  it('approving the companion beside a settled ask_user executes it, then yields', async () => {
    // DEFAULT config: ask_user is allowed and settles live; only the
    // companion write is gated. The resume must run the approved effect and
    // still end the turn on the card.
    const gate = createGateStub({ 'fs.write': 'user-approval' });
    const run = await suspendQuestionRun({ gate, withCompanionWrite: true });
    expect(run.suspendedToolName).toBe('fs.write');
    expect(run.harness.written).toHaveLength(0);

    run.approvalResolution.setResolution({
      resolutionId: 'resolution-write-approve',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.generationCount()).toBe(1);

    // The approved effect happened exactly once…
    expect(run.harness.written).toEqual([WRITE_INPUT]);
    // …and BOTH tool results are durable in the terminal checkpoint: the
    // card settled live before the suspension, the write settled on resume.
    const terminal = run.durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    const messages = JSON.stringify(terminal?.messages);
    expect(messages).toContain('"presented":true');
    expect(messages).toContain('"created":true');

    // The card still lands on the LAST projected row.
    expect(questionParts(run.projected).at(-1)).toBe(true);
  });

  it('denying the companion beside a settled ask_user still yields: the card is already up', async () => {
    // The card settled live before the suspension, so refusing the companion
    // changes nothing about the question in front of the user — the denial
    // closes durably (execution-denied, no effect ran) and the turn ends on
    // the card with no follow-up generation.
    const gate = createGateStub({ 'fs.write': 'user-approval' });
    const run = await suspendQuestionRun({ gate, withCompanionWrite: true });

    run.approvalResolution.setResolution({
      resolutionId: 'resolution-write-deny',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: false,
      reason: 'not that file',
    });
    gate.denied.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.generationCount()).toBe(1);
    expect(run.harness.written).toHaveLength(0);
    const terminal = run.durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(terminal?.terminalError).toBeUndefined();
    const messages = JSON.stringify(terminal?.messages);
    expect(messages).toContain('"presented":true');
    expect(messages).toContain('execution-denied');
    expect(questionParts(run.projected).at(-1)).toBe(true);
  });

  it('a gated ask_user whose replay FAILS does not yield: the model receives its error like the live path', async () => {
    // A failed replay presents no card; its settled error reaches a fresh
    // model generation after the replay result has been committed.
    const gate = createGateStub({ ask_user: 'user-approval' });
    const run = await suspendQuestionRun({
      gate,
      askUserReplayFails: true,
      followUpText: 'The question could not be shown.',
    });
    expect(run.suspendedToolName).toBe('ask_user');

    run.approvalResolution.setResolution({
      resolutionId: 'resolution-ask-approve-fail',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    // The follow-up sees the error instead of silently completing an empty yield.
    expect(run.generationCount()).toBe(2);
    const terminal = run.durability.checkpoints.at(-1);
    expect(terminal?.terminalError).toBeUndefined();
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(JSON.stringify(terminal?.messages)).toContain('error-text');
    expect(questionParts(run.projected).every((flag) => flag === false)).toBe(true);
  });

  it('denying a gated ask_user keeps the ordinary denial outcome: the model responds', async () => {
    // Denial semantics, unchanged and stated: no card exists (the durable
    // result is execution-denied, which promotion refuses), so the model gets
    // its normal follow-up generation to react to the refusal and the run
    // completes on that reply.
    const gate = createGateStub({ ask_user: 'user-approval' });
    const run = await suspendQuestionRun({ gate, followUpText: 'Understood, no question.' });

    run.approvalResolution.setResolution({
      resolutionId: 'resolution-ask-deny',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: false,
      reason: 'not now',
    });
    gate.denied.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    // The follow-up generation DID dispatch — denial is not a yield.
    expect(run.generationCount()).toBe(2);
    const terminal = run.durability.checkpoints.at(-1);
    expect(terminal?.terminalFinishReason).toBe('stop');
    expect(JSON.stringify(terminal?.messages)).toContain('execution-denied');
    // No question card anywhere: nothing was put in front of the user.
    expect(questionParts(run.projected).every((flag) => flag === false)).toBe(true);
  });
});
