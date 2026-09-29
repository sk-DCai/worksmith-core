// CL-842: "We sell about 40 flat whites on Mondays. Remember that." stored the
// word "that" twice: once from the inline finalize write (`agent-turn:<run>`,
// type context) and once from curation of the "User said" evidence
// (`curation:evidence:…`, type fact). "that" is a stopword, so the write
// authority saw no overlap between the two and created a second row.
//
// This drives both real writers through the real write authority into one
// store: the finalizer's `writeMemories`, then curation of the same message.
// Both must resolve the pointer to the same fact, so the second write
// reinforces the first and the store holds exactly one row.

import { describe, expect, it } from 'vitest';

import { curateEvidence } from '../../memory/curation.js';
import { createInMemoryMemoryStore } from '../../memory/in-memory-memory-store.js';
import { applyMemoryWrite } from '../../memory/write-authority.js';
import { ok } from '../../shared/result.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { finalizeAgentTurn } from '../turn-finalization.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const FACT = 'We sell about 40 flat whites on Mondays';

function portsWriting(store: ReturnType<typeof createInMemoryMemoryStore>): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: {
      runModelStep: async () => {
        throw new Error('finalization must not dispatch a model step');
      },
    },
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
    memoryWrite: {
      upsert: async ({ draft }) => {
        const result = await applyMemoryWrite(store, draft, { now: 1_000 });
        if (!result.ok) throw new Error(result.error.message);
        return ok({ redaction: result.value.redaction });
      },
    },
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

function turn(prompt: string): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'msg-1',
    prompt,
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
  };
}

/** Run the inline finalize write, then curate the same message into the store. */
async function teachThroughBothWriters(prompt: string) {
  const store = createInMemoryMemoryStore();
  const finalized = await finalizeAgentTurn({
    turn: turn(prompt),
    ports: portsWriting(store),
    runId: 'run-1',
    modelId: MODEL_ID,
    stream: { uiMessages: [], steps: [], finishReason: 'stop' },
  });
  expect(finalized.ok).toBe(true);

  const curated = curateEvidence([
    {
      id: 'ev-1',
      agentId: 'agent-1',
      conversationId: 'conv-1',
      kind: 'user_message',
      title: 'User message',
      text: `User said: ${prompt}`,
      sourceRefs: [{ kind: 'message', id: 'msg-1' }],
      createdAt: 1_000,
    },
  ]);
  for (const decision of curated.decisions) {
    if (decision.kind !== 'promote') continue;
    const result = await applyMemoryWrite(store, decision.draft, {
      now: 2_000,
      correctionOverride: decision.correction,
    });
    expect(result.ok).toBe(true);
  }
  return store.listByScope({ kind: 'agent', agentId: 'agent-1' });
}

describe('a pointer-back teach reaches memory as the fact, once', () => {
  it('stores the pointed-at fact as one row from both writers', async () => {
    const rows = await teachThroughBothWriters(`${FACT}. Remember that.`);
    expect(rows.map((row) => ({ content: row.content, source: row.source }))).toEqual([
      { content: FACT, source: 'agent-turn:run-1' },
    ]);
  });

  it('stores nothing when the message has no fact to point back to', async () => {
    expect(await teachThroughBothWriters('Remember that.')).toEqual([]);
  });
});
