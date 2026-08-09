// Live QA regression (2026-08-10, slot vfy-fetch): the model called `web.fetch`
// with `http://example.com/`, the approval card named that URL correctly, and
// "Do it once" then dispatched the literal string `[REDACTED_URL]` as the
// tool's real input. The fetch failed with "not a valid web address" and a
// SECOND card was raised for the placeholder — so `http://` was unusable
// although the tool advertises it, and every other non-https refusal reported
// the generic invalid-address reason instead of its own.
//
// These tests drive the REAL sanitizer and the REAL `web.fetch` tool: the first
// through `createAiSdkModelStepRunner` + `streamText`'s approved-resume surface
// (which re-reads the paused call's `input` from the durable checkpoint), the
// second straight from the sanitized value into the tool that judges it. A
// stubbed sanitizer or a hand-written input would prove nothing about either.

import {
  readUIMessageStream,
  simulateReadableStream,
  type ToolSet,
  type UIMessage,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';

import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { buildFetchTools } from '../../tools/fetch/fetch-tools.js';
import type { HttpHopRequest } from '../../tools/fetch/transport-port.js';
import {
  createAiSdkModelStepRunner,
  type ToolApprovalQuery,
  type ToolApprovalStatusValue,
} from '../ai-sdk-model-step-runner.js';
import { createInMemoryApprovalResolution } from '../in-memory-approval-resolution.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { sanitizeDurableModelValue } from '../model-step-sanitizer.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const PLAIN_HTTP_URL = 'http://example.com/notes';
const PAGE_TEXT = 'the page the user consented to';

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

/** Generation 1: a gated `web.fetch` call and nothing else. */
function suspendingFetchStream(url: string) {
  const input = JSON.stringify({ url });
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'tool-input-start' as const, id: 'call-fetch-1', toolName: 'web.fetch' },
        { type: 'tool-input-delta' as const, id: 'call-fetch-1', delta: input },
        { type: 'tool-input-end' as const, id: 'call-fetch-1' },
        {
          type: 'tool-call' as const,
          toolCallId: 'call-fetch-1',
          toolName: 'web.fetch',
          input,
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

/**
 * The REAL `web.fetch`, over a transport and resolver that never open a socket.
 * Only the two ports are doubled — the URL policy, the address check and the
 * redirect loop are the shipped ones, so the reasons this test reads are the
 * reasons production produces.
 */
function createFetchHarness() {
  const requested: HttpHopRequest[] = [];
  const tools: ToolSet = buildFetchTools({
    transport: {
      async request(request) {
        requested.push(request);
        return {
          ok: true,
          value: {
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: PAGE_TEXT,
            byteLength: PAGE_TEXT.length,
            truncatedAtByteCap: false,
          },
        };
      },
    },
    resolver: {
      async resolve(hostname) {
        return hostname === 'example.com'
          ? { ok: true, addresses: ['93.184.216.34'] }
          : { ok: false, reason: 'fetch_dns_failed' };
      },
    },
  });
  return { tools, requested };
}

/** Mirrors RunGateRuntime.approvalStatusFor: resolved refs first, then ask. */
function createGateStub() {
  const approved = new Set<string>();
  const resolver = async (query: ToolApprovalQuery): Promise<ToolApprovalStatusValue> =>
    approved.has(query.toolCallId) ? 'approved' : 'user-approval';
  return { approved, resolver };
}

function baseInput(): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'Open that page for me.',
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

/** Drive the real SDK to the durable approval suspension for one URL. */
async function suspendApprovedFetch(url: string) {
  const durability = createInMemoryTurnDurability();
  const approvalResolution = createInMemoryApprovalResolution();
  const gate = createGateStub();
  const harness = createFetchHarness();
  let generation = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      generation += 1;
      return generation === 1 ? suspendingFetchStream(url) : textStream('Here is what it said.');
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

  const suspended = await runAgentTurn(baseInput(), ports());
  expect(suspended.ok && !suspended.value.cancelled && suspended.value.suspended).toBe(true);
  const suspension = durability.checkpoints.at(-1)?.terminalSuspension;
  if (suspension?.kind !== 'approval' || !suspension.approvalId) {
    throw new Error('expected a durable approval suspension');
  }
  expect(harness.requested).toHaveLength(0);
  return {
    durability,
    approvalResolution,
    gate,
    harness,
    ports,
    approvalId: suspension.approvalId,
    toolCallId: suspension.toolCallId,
  };
}

describe('an approved http:// fetch replays the URL the user consented to', () => {
  it('keeps the exact URL in the durable suspension checkpoint', async () => {
    const run = await suspendApprovedFetch(PLAIN_HTTP_URL);

    expect(JSON.stringify(run.durability.checkpoints.at(-1)?.messages)).toContain(PLAIN_HTTP_URL);
  });

  it('dispatches that URL to the transport, not the placeholder, and succeeds', async () => {
    const run = await suspendApprovedFetch(PLAIN_HTTP_URL);
    run.approvalResolution.setResolution({
      resolutionId: 'resolution-approve-fetch',
      approvalId: run.approvalId,
      toolCallId: run.toolCallId,
      approved: true,
    });
    run.gate.approved.add(run.toolCallId);

    const resumed = await runAgentTurn(baseInput(), run.ports());

    expect(resumed.ok).toBe(true);
    expect(run.harness.requested.map((request) => request.url)).toEqual([PLAIN_HTTP_URL]);
    const finalMessages = JSON.stringify(run.durability.checkpoints.at(-1)?.messages);
    expect(finalMessages).toContain('"ok":true');
    expect(finalMessages).toContain(PAGE_TEXT);
    // The placeholder is not a URL: dispatching it raised a SECOND card for a
    // string the user never saw, which is the shape this pins shut.
    expect(finalMessages).not.toContain('[REDACTED_URL]');
  });

  it('never shows the raw non-https URL in the public transcript projection', async () => {
    const run = await suspendApprovedFetch(PLAIN_HTTP_URL);
    let replayed: UIMessage | undefined;
    const stream = new ReadableStream({
      start(controller) {
        for (const record of run.durability.chunks) controller.enqueue(record.chunk);
        controller.close();
      },
    });
    for await (const message of readUIMessageStream({ stream })) replayed = message;

    // The public pass is a projection, never a re-dispatch, so it keeps the
    // stricter https-only rule. Both passes are asserted because only one of
    // them decides what the tool actually receives.
    expect(JSON.stringify(replayed)).toContain('[REDACTED_URL]');
  });
});

/**
 * The other half of the same defect: a URL the tool WILL refuse must reach it
 * intact, because each refusal names a different next move. Replacing them all
 * with `[REDACTED_URL]` collapsed four distinct reasons into `fetch_url_invalid`
 * and the agent then mis-explained which rule had fired.
 */
describe('a refused URL reaches the tool with its own reason intact', () => {
  const callFetch = async (url: string): Promise<Record<string, unknown>> => {
    const replayed = (
      sanitizeDurableModelValue({
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'web.fetch',
        input: { url },
      }) as { readonly input: { readonly url: string } }
    ).input.url;
    const definition = createFetchHarness().tools['web.fetch'] as unknown as {
      execute: (value: unknown) => Promise<Record<string, unknown>>;
    };
    return definition.execute({ url: replayed });
  };

  // The catalog's `code` is a coarse class — three of these share
  // `invalid_input` — so the MESSAGE is what tells the model which rule fired
  // and what to do next. That is the thing the placeholder was destroying.
  const INVALID_ADDRESS = 'That is not a valid web address.';

  it.each([
    ['ftp://example.com/pub', 'Only http and https web addresses can be opened.'],
    ['https://example.com:8443/status', 'Only the standard web ports can be opened.'],
    ['http://localhost:8080/admin', 'Only the standard web ports can be opened.'],
    [
      'http://127.0.0.1/admin',
      'That address is on this computer or a private network, and this agent only opens public websites.',
    ],
  ])('answers %s with its own reason, not the generic one', async (url, message) => {
    const result = await callFetch(url);

    expect(result.ok).toBe(false);
    expect((result.error as { readonly message: string }).message).toBe(message);
    expect((result.error as { readonly message: string }).message).not.toBe(INVALID_ADDRESS);
  });
});
