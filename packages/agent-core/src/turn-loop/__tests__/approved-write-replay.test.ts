// Live QA regression (2026-08-04): an approved fs.write suspended, the user
// chose "Do it once", and the resumed run failed with the public
// internal_boundary_error ("A safe response could not be read") — no file, no
// footprint. The replay-critical surface is the DURABLE checkpoint messages:
// the AI SDK's approved-resume re-reads the paused call's `input` from the
// assistant tool-call part persisted at suspension time and re-validates it
// against the tool's input schema before any I/O. These tests drive the REAL
// `createAiSdkModelStepRunner` + `streamText` end to end (the scripted W3 gate
// smoke bypassed this surface, which is how the defect escaped it).
import { uiMessageChunkSequenceSchema } from '@worksmith/protocol';
import {
  readUIMessageStream,
  simulateReadableStream,
  type ToolSet,
  tool,
  type UIMessage,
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
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const TARGET_PATH = '/Users/tester/Documents/reports/expenses.csv';
const FILE_CONTENTS = 'month,total\nJanuary,1250.75\n';
const WRITE_INPUT = { path: TARGET_PATH, contents: FILE_CONTENTS } as const;
const SECRET = 'sk-live_4242424242424242abcd';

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

/** Generation 1: prose naming the private path + secret, then the gated call. */
function suspendingWriteStream(toolInput: Record<string, unknown> = WRITE_INPUT) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 'text-1' },
        {
          type: 'text-delta' as const,
          id: 'text-1',
          delta: `Saving the report to ${TARGET_PATH} using key ${SECRET}.`,
        },
        { type: 'text-end' as const, id: 'text-1' },
        {
          type: 'tool-input-start' as const,
          id: 'call-write-1',
          toolName: 'fs.write',
        },
        {
          type: 'tool-input-delta' as const,
          id: 'call-write-1',
          delta: JSON.stringify(toolInput),
        },
        { type: 'tool-input-end' as const, id: 'call-write-1' },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-write-1',
          toolName: 'fs.write',
          input: JSON.stringify(toolInput),
        },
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

/** A minimal fs.write with the REAL tool's strict schema + grant behaviour. */
function createWriteHarness(grantRoot = '/Users/tester/Documents') {
  const written: Array<{ readonly path: string; readonly contents: string }> = [];
  const inputSchema = z
    .object({ path: z.string().min(1).max(4096), contents: z.string() })
    .strict();
  const tools: ToolSet = {
    'fs.write': tool({
      description: 'Save a file inside a granted folder. Provide an absolute path.',
      inputSchema,
      async execute(input: z.infer<typeof inputSchema>) {
        if (!input.path.startsWith(`${grantRoot}/`)) {
          return {
            ok: false as const,
            error: { code: 'out_of_grant' as const, message: 'Outside granted folders.' },
          };
        }
        written.push({ path: input.path, contents: input.contents });
        return { ok: true as const, path: input.path, created: true };
      },
    }),
  };
  return { tools, written };
}

/**
 * Mirrors RunGateRuntime.approvalStatusFor: resolution refs first (a resolved
 * call NEVER re-asks), then ask for anything else.
 */
function createGateStub() {
  const approved = new Set<string>();
  const denied = new Set<string>();
  const asks: ToolApprovalQuery[] = [];
  const resolver = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> => {
    if (approved.has(query.toolCallId)) return 'approved';
    if (denied.has(query.toolCallId)) return 'denied';
    asks.push(query);
    return 'user-approval';
  };
  return { approved, denied, asks, resolver };
}

function baseInput(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Please save my expense report.',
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
    timelineProjection: {
      writeMessageTimeline: async () => ok(undefined),
    },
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

interface SuspendedRun {
  readonly durability: ReturnType<typeof createInMemoryTurnDurability>;
  readonly approvalResolution: ReturnType<typeof createInMemoryApprovalResolution>;
  readonly gate: ReturnType<typeof createGateStub>;
  readonly harness: ReturnType<typeof createWriteHarness>;
  readonly model: MockLanguageModelV4;
  readonly ports: () => RunAgentTurnPorts;
  readonly approvalId: string;
  readonly toolCallId: string;
}

/** Drive the real SDK to the durable approval suspension. */
async function suspendApprovedWrite(
  options: {
    readonly toolInput?: Record<string, unknown>;
    readonly failFirstResumePreAcceptance?: boolean;
    readonly maxSteps?: number;
  } = {}
): Promise<SuspendedRun> {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const gate = createGateStub();
  const harness = createWriteHarness();
  let generation = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generation += 1;
      return generation === 1
        ? suspendingWriteStream(options.toolInput)
        : textStream('The report has been saved.');
    },
  });
  let resolveCalls = 0;
  const stepRunner = createAiSdkModelStepRunner({
    resolveModel: () => {
      resolveCalls += 1;
      if (options.failFirstResumePreAcceptance === true && resolveCalls === 2) {
        throw new Error('transient provider client reconstruction failure');
      }
      return model;
    },
    toolApproval: gate.resolver,
  });
  const ports = () =>
    basePorts({
      modelStepRunner: stepRunner,
      turnDurability: durability,
      toolRegistry: { buildTools: async () => harness.tools },
      approvalResolution,
    });

  const suspendedResult = await runAgentTurn(baseInput(), ports(), { maxSteps: options.maxSteps });
  expect(
    suspendedResult.ok && !suspendedResult.value.cancelled && suspendedResult.value.suspended
  ).toBe(true);
  const suspension = durability.checkpoints.at(-1)?.terminalSuspension;
  if (suspension?.kind !== 'approval' || !suspension.approvalId) {
    throw new Error('expected a durable approval suspension');
  }
  expect(harness.written).toHaveLength(0);
  return {
    durability,
    approvalResolution,
    gate,
    harness,
    model,
    ports,
    approvalId: suspension.approvalId,
    toolCallId: suspension.toolCallId,
  };
}

/**
 * L2-3 (card v1.1): `activeTools` changes the tool definitions the SDK sends,
 * and a changed definition list breaks the provider's cached prompt prefix. These
 * compare what the PROVIDER received — the mock model's recorded call options —
 * rather than any fingerprint of the registry.
 */
describe('the same tool definitions on every step (L2-3)', () => {
  it('sends identical tools and prompt start on consecutive steps of one turn', async () => {
    const gate = createGateStub();
    gate.approved.add('call-write-1');
    const harness = createWriteHarness();
    let generation = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        generation += 1;
        return generation === 1 ? suspendingWriteStream() : textStream('Saved.');
      },
    });
    const result = await runAgentTurn(
      baseInput(),
      basePorts({
        modelStepRunner: createAiSdkModelStepRunner({
          resolveModel: () => model,
          toolApproval: gate.resolver,
        }),
        toolRegistry: { buildTools: async () => harness.tools },
      })
    );
    expect(result.ok).toBe(true);
    expect(harness.written).toEqual([WRITE_INPUT]);
    const [first, second] = model.doStreamCalls;
    expect(second).toBeDefined();
    expect(JSON.stringify(second?.tools)).toBe(JSON.stringify(first?.tools));
    // The system prompt and the first user message (with its volatile tail).
    expect(JSON.stringify(second?.prompt.slice(0, 2))).toBe(
      JSON.stringify(first?.prompt.slice(0, 2))
    );
  });

  it('sends identical tools and prompt start after an approval suspension resumes', async () => {
    const run = await suspendApprovedWrite();
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-l2-3',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);
    expect(await runAgentTurn(baseInput(), run.ports())).toMatchObject({ ok: true });
    const [suspended, resumed] = run.model.doStreamCalls;
    expect(resumed).toBeDefined();
    expect(JSON.stringify(suspended?.tools)).toContain('fs.write');
    expect(JSON.stringify(resumed?.tools)).toBe(JSON.stringify(suspended?.tools));
    expect(JSON.stringify(resumed?.prompt.slice(0, 2))).toBe(
      JSON.stringify(suspended?.prompt.slice(0, 2))
    );
  });
});

describe('approved fs.write replay through the real SDK resume surface', () => {
  it('reserves both model steps for an approved write and its final answer', async () => {
    const run = await suspendApprovedWrite({ maxSteps: 2 });
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-budget',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);
    expect(await runAgentTurn(baseInput(), run.ports())).toMatchObject({ ok: true });
    expect(run.harness.written).toEqual([WRITE_INPUT]);
    expect(run.model.doStreamCalls).toHaveLength(2);
    const checkpoint = run.durability.checkpoints.at(-1);
    expect(checkpoint).toMatchObject({ stepIndex: 3, maxSteps: 2, terminalFinishReason: 'stop' });
    expect(checkpoint?.steps).toHaveLength(2);
    expect(JSON.stringify(checkpoint?.messages)).toContain('The report has been saved.');
    await runAgentTurn(baseInput(), run.ports());
    expect(run.harness.written).toHaveLength(1);
    expect(run.model.doStreamCalls).toHaveLength(2);
  });

  it('preserves the replay-critical tool input in the durable suspension checkpoint', async () => {
    const run = await suspendApprovedWrite();
    const checkpoint = run.durability.checkpoints.at(-1);
    const serialized = JSON.stringify(checkpoint?.messages);
    // The exact validated argument must survive byte-for-byte…
    expect(serialized).toContain(TARGET_PATH);
    expect(serialized).toContain(JSON.stringify(FILE_CONTENTS).slice(1, -1));
    // …while credentials stay redacted everywhere.
    expect(serialized).not.toContain(SECRET);
  });

  it('keeps a credential-bearing replay payload out of the public transcript', async () => {
    const privateContents = `${FILE_CONTENTS}token,${SECRET}\n`;
    const run = await suspendApprovedWrite({
      toolInput: { path: TARGET_PATH, contents: privateContents },
    });
    const checkpoint = run.durability.checkpoints.at(-1);

    // The private model-message checkpoint must keep exact bytes for replay.
    expect(JSON.stringify(checkpoint?.messages)).toContain(SECRET);
    expect(JSON.stringify(checkpoint?.privateUiMessage)).toContain(TARGET_PATH);
    expect(JSON.stringify(checkpoint?.privateUiMessage)).toContain(
      JSON.stringify(privateContents).slice(1, -1)
    );
    // Renderer-facing UI state and stream chunks are a separate projection and
    // must never receive that private payload verbatim.
    const publicTranscript = JSON.stringify({
      uiMessages: checkpoint?.uiMessages,
      chunks: run.durability.chunks,
    });
    expect(publicTranscript).not.toContain(SECRET);
    expect(publicTranscript).not.toContain(privateContents);
    expect(publicTranscript).toContain('[REDACTED]');
    const persistedChunks = run.durability.chunks.map((record) => record.chunk);
    expect(
      persistedChunks
        .filter((chunk) => chunk.type === 'tool-input-delta')
        .map((chunk) => chunk.inputTextDelta)
    ).toEqual([
      // CR-5: the masked base name rides beside the redacted path; nothing else does.
      JSON.stringify({ path: '[REDACTED_PATH]', contents: '[REDACTED]', pathName: 'expenses.csv' }),
    ]);

    // The internal collector kept valid raw delta state even though the public
    // bytes did not. Approving this suspended message therefore replays the
    // exact credential-looking file contents, not a redaction placeholder.
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-private-boundary',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);
    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.harness.written).toEqual([{ path: TARGET_PATH, contents: privateContents }]);
    const terminalSequence = uiMessageChunkSequenceSchema.safeParse(
      run.durability.chunks.map((record) => record.chunk)
    );
    expect(
      terminalSequence.success,
      terminalSequence.success ? undefined : JSON.stringify(terminalSequence.error.issues)
    ).toBe(true);
    let replayedPublicMessage: UIMessage | undefined;
    const publicReplayStream = new ReadableStream({
      start(controller) {
        for (const record of run.durability.chunks) controller.enqueue(record.chunk);
        controller.close();
      },
    });
    for await (const message of readUIMessageStream({ stream: publicReplayStream })) {
      replayedPublicMessage = message;
    }
    expect(replayedPublicMessage).toMatchObject({
      role: 'assistant',
      parts: expect.arrayContaining([
        expect.objectContaining({
          type: 'tool-fs.write',
          state: 'output-available',
          input: { path: '[REDACTED_PATH]', contents: '[REDACTED]', pathName: 'expenses.csv' },
        }),
      ]),
    });
    expect(JSON.stringify(replayedPublicMessage)).not.toContain(SECRET);
    expect(JSON.stringify(replayedPublicMessage)).not.toContain(privateContents);
  });

  it('resumes an approved absolute-path write with the original arguments, exactly once', async () => {
    const run = await suspendApprovedWrite();
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-approve-1',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.cancelled).toBe(false);
    if (resumed.value.cancelled) return;
    expect(resumed.value.suspended).toBeUndefined();

    // The write executed with the ORIGINAL validated arguments, exactly once.
    expect(run.harness.written).toEqual([{ path: TARGET_PATH, contents: FILE_CONTENTS }]);

    // The durable terminal state carries the honest tool result.
    const finalCheckpoint = run.durability.checkpoints.at(-1);
    expect(finalCheckpoint?.terminalFinishReason).toBe('stop');
    const finalMessages = JSON.stringify(finalCheckpoint?.messages);
    expect(finalMessages).toContain('"ok":true');
    expect(finalMessages).toContain(TARGET_PATH);
    expect(finalMessages).not.toContain(SECRET);

    // Replaying the settled turn must not re-execute the effect.
    const replay = await runAgentTurn(baseInput(), run.ports());
    expect(replay.ok).toBe(true);
    expect(run.harness.written).toHaveLength(1);
  });

  it('retries a pre-acceptance approval resume with a self-contained reset lifecycle', async () => {
    const run = await suspendApprovedWrite({ failFirstResumePreAcceptance: true });
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-approve-retry',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.durability.resets).toEqual([{ runId: 'run-1', generation: 1, reason: 'retry' }]);
    expect(run.harness.written).toEqual([{ path: TARGET_PATH, contents: FILE_CONTENTS }]);

    // A provider retry resets the durable UI lifecycle to initial. The resumed
    // message reader still needs the suspended UI-message seed, but the durable
    // generation must independently reconstruct a complete lifecycle rather
    // than suppressing its start/start-step as if the old generation were open.
    const retryChunks = run.durability.chunks
      .filter((record) => record.generation === 1)
      .map((record) => record.chunk);
    expect(
      uiMessageChunkSequenceSchema.safeParse(retryChunks).success,
      JSON.stringify({ retryChunks, uiMessages: run.durability.checkpoints[1]?.uiMessages })
    ).toBe(true);
    let replayedRetryMessage: UIMessage | undefined;
    const retryReplayStream = new ReadableStream({
      start(controller) {
        for (const chunk of retryChunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    for await (const message of readUIMessageStream({ stream: retryReplayStream })) {
      replayedRetryMessage = message;
    }
    expect(replayedRetryMessage).toMatchObject({
      role: 'assistant',
      parts: expect.arrayContaining([
        expect.objectContaining({
          type: 'tool-fs.write',
          state: 'output-available',
          input: { path: '[REDACTED_PATH]', contents: '[REDACTED]', pathName: 'expenses.csv' },
        }),
      ]),
    });

    // Settled replay remains idle: the approved effect was not duplicated.
    await expect(runAgentTurn(baseInput(), run.ports())).resolves.toMatchObject({ ok: true });
    expect(run.harness.written).toHaveLength(1);
  });

  it('keeps a denied write denied: no execution, no file, and the run still advances', async () => {
    const run = await suspendApprovedWrite();
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-deny-1',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: false,
      reason: 'not permitted',
    });
    run.gate.denied.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.harness.written).toHaveLength(0);
    const finalMessages = JSON.stringify(run.durability.checkpoints.at(-1)?.messages);
    expect(finalMessages).toContain('execution-denied');
  });

  it('keeps an approved out-of-grant write unexecuted with a typed denial and no file', async () => {
    const outOfGrant = { path: '/etc/passwd-shadow.csv', contents: FILE_CONTENTS };
    const run = await suspendApprovedWrite({ toolInput: outOfGrant });
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-approve-oog',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());
    expect(resumed.ok).toBe(true);
    expect(run.harness.written).toHaveLength(0);
    // The durable tool result stays an honest typed failure (the sanitizer
    // replaces `error` field TEXT, never the ok:false disposition).
    const finalMessages = JSON.stringify(run.durability.checkpoints.at(-1)?.messages);
    expect(finalMessages).toContain('"ok":false');
    expect(finalMessages).not.toContain('"created":true');
  });
});
