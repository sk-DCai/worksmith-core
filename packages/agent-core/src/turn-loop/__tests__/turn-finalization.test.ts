// Turn finalization promotes the ask_user tool's settled output into the
// durable transcript parts (seam 3) — the producer half of the choice card.
//
// WHY THIS SEAM AND NOT A UNIT of the normalization function: the protocol
// tests already pin what `transcriptInteractivePartFromUiPart` accepts. What
// they cannot pin is that finalization actually WALKS the assistant message's
// tool parts through it and hands the result to the transcript port — the two
// facts that make the card land in front of the user. This drives the real
// `finalizeAgentTurn` with a settled ask_user tool part and asserts the exact
// durable question part reaches `writeAssistantMessage`.

import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import type { TranscriptAssistantMessage } from '../../projection/transcript-projection.js';
import { ok } from '../../shared/result.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { finalizeAgentTurn } from '../turn-finalization.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'anthropic/claude-haiku-4-5-20251001';

const MODEL_ROUTING = {
  defaultModelByTask: { chat: MODEL_ID, plan: MODEL_ID, summary: MODEL_ID, tool_assist: MODEL_ID },
  candidateModelIds: [],
  capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
} as const;

/** Collects every assistant message the finalization pass writes durably. */
function recordingProjection(): {
  readonly port: NonNullable<RunAgentTurnPorts['transcriptProjection']>;
  readonly written: TranscriptAssistantMessage[];
} {
  const written: TranscriptAssistantMessage[] = [];
  return {
    written,
    port: {
      async writeAssistantMessage(message) {
        written.push(message);
        return ok(undefined);
      },
    },
  };
}

function buildPorts(
  transcriptProjection: NonNullable<RunAgentTurnPorts['transcriptProjection']>
): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    transcriptProjection,
    modelStepRunner: {
      runModelStep: async () => {
        throw new Error('finalization must not dispatch a model step');
      },
    },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'anthropic',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: createInMemoryTurnDurability(),
    toolLifecycle: createInMemoryToolLifecycle(),
    runtimeMetadata: { getRunId: () => 'run-1' },
    modelRouting: MODEL_ROUTING,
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
    costMeter: { recordModelUsage: async () => {} },
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

const TURN: RunAgentTurnInput = {
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'msg-in-1',
  prompt: 'Tidy my inbox.',
  hasAttachments: false,
  modelId: MODEL_ID,
  agentRunId: 'run-1',
};

/** The settled assistant message a turn that ends on ask_user produces. */
const ASKING_MESSAGE = {
  id: 'asst-1',
  role: 'assistant',
  parts: [
    { type: 'text', text: 'I found 14 archives that look safe.' },
    {
      type: 'tool-ask_user',
      toolCallId: 'call-1',
      state: 'output-available',
      input: {
        prompt: '14 easy archives — archive them all?',
        options: [{ label: 'Archive all' }, { label: 'Review first' }],
      },
      output: {
        ok: true,
        presented: true,
        card: {
          prompt: '14 easy archives — archive them all?',
          options: ['Archive all', 'Review first'],
          allowFreeText: true,
        },
        note: 'The question is now in front of the user.',
      },
    },
  ],
} as unknown as UIMessage;

describe('finalization promotes ask_user output to the durable question part', () => {
  it('hands the exact durable part to writeAssistantMessage', async () => {
    const projection = recordingProjection();
    const result = await finalizeAgentTurn({
      turn: TURN,
      ports: buildPorts(projection.port),
      runId: 'run-1',
      modelId: MODEL_ID,
      stream: { uiMessages: [ASKING_MESSAGE], steps: [], finishReason: 'stop' },
    });
    expect(result.ok).toBe(true);
    expect(projection.written).toHaveLength(1);
    expect(projection.written[0]?.parts).toEqual([
      {
        type: 'question',
        prompt: '14 easy archives — archive them all?',
        options: ['Archive all', 'Review first'],
        allowFreeText: true,
      },
    ]);
  });

  it('promotes nothing from a call that never settled with a result', async () => {
    const projection = recordingProjection();
    const denied = {
      id: 'asst-2',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Asking…' },
        {
          type: 'tool-ask_user',
          toolCallId: 'call-2',
          state: 'output-denied',
          input: { prompt: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
        },
      ],
    } as unknown as UIMessage;
    const result = await finalizeAgentTurn({
      turn: TURN,
      ports: buildPorts(projection.port),
      runId: 'run-1',
      modelId: MODEL_ID,
      stream: { uiMessages: [denied], steps: [], finishReason: 'stop' },
    });
    expect(result.ok).toBe(true);
    expect(projection.written).toHaveLength(1);
    expect(projection.written[0]?.parts).toEqual([]);
  });
});

it('promotes a connection tool result into durable chat cards without another model dispatch', async () => {
  const projection = recordingProjection();
  const card = {
    type: 'connector-card',
    toolkitSlug: 'gmail',
    name: 'Gmail',
    agentId: 'agent-1',
    status: 'authorize',
    access: 'not-granted',
    connectionId: 'composio-gmail',
  } as const;
  const message = {
    id: 'connection-message',
    role: 'assistant',
    parts: [
      {
        type: 'text',
        text: 'I can summarize important mail and draft replies. Give this bot access to get started.',
      },
      {
        type: 'tool-suggest_app_connection',
        toolCallId: 'connection-card',
        input: { toolkitSlug: 'gmail' },
        state: 'output-available',
        output: { ok: true, cards: [card] },
      },
    ],
  } as unknown as UIMessage;
  const result = await finalizeAgentTurn({
    turn: TURN,
    ports: buildPorts(projection.port),
    runId: 'run-1',
    modelId: MODEL_ID,
    stream: { uiMessages: [message], steps: [], finishReason: 'stop' },
  });
  expect(result.ok).toBe(true);
  expect(projection.written).toEqual([expect.objectContaining({ parts: [card] })]);
});
