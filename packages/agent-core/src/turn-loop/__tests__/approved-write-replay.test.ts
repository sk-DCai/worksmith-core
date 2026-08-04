// Live QA regression (2026-08-04): an approved fs.write suspended, the user
// chose "Do it once", and the resumed run failed with the public
// internal_boundary_error ("A safe response could not be read") — no file, no
// footprint. The replay-critical surface is the DURABLE checkpoint messages:
// the AI SDK's approved-resume re-reads the paused call's `input` from the
// assistant tool-call part persisted at suspension time and re-validates it
// against the tool's input schema before any I/O. These tests drive the REAL
// `createAiSdkModelStepRunner` + `streamText` end to end (the scripted W3 gate
// smoke bypassed this surface, which is how the defect escaped it).
import { simulateReadableStream, type ToolSet, tool } from 'ai';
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
      writeTaskOrProject: async () => ok(undefined),
      writeArtifactMetadata: async () => ok(undefined),
      writeResultRefMetadata: async () => ok(undefined),
      writeApprovalOrInterrupt: async () => ok(undefined),
      writeAuditEvent: async () => ok(undefined),
      writeDeliveryOutbox: async () => ok(undefined),
      writeMemoryMutation: async () => ok(undefined),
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
    memoryWrite: { upsert: async () => ok(undefined) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: createInMemoryCostMeter(),
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'test' }) },
      promote: async () => ok(undefined),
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
  options: { readonly toolInput?: Record<string, unknown> } = {}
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

  const suspendedResult = await runAgentTurn(baseInput(), ports());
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

describe('approved fs.write replay through the real SDK resume surface', () => {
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
