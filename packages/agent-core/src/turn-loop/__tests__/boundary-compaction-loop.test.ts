// L2-5: between compactions the surface stays append-only (L2-4), and a
// compaction is the ONE point where the prefix changes: at a sub-task boundary,
// committed in the checkpoint that follows the boundary step.
//
// Driven through the real `runAgentTurn` with a small measured budget: reading
// steps grow the surface past the trigger, a plain boundary waits, and the step
// that writes a file (a preferred boundary) compacts.

import type { ModelMessage, UIMessage } from 'ai';
import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { ok } from '../../shared/result.js';
import type { CompactionRecord } from '../compaction-ports.js';
import { SUMMARY_OPEN } from '../compaction-survival.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { ModelStepInput, ModelStepResult, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'claude-sonnet-4-5';
const STEPS = 14;
/** The step that writes a file: the first preferred boundary past the trigger. */
const WRITE_STEP = 10;
/** About 3 000 estimated tokens per reading step. */
const BIG_OUTPUT = 'row '.repeat(3_000);

const HISTORY: readonly ModelMessage[] = [
  { role: 'user', content: 'an earlier question' },
  { role: 'assistant', content: 'an earlier answer' },
];

function toolStep(input: ModelStepInput): ModelStepResult {
  const id = `call-${input.stepIndex}`;
  const toolName = input.stepIndex === WRITE_STEP ? 'fs.write' : 'lookup';
  return {
    uiMessages: [{ id: `asst-${id}`, role: 'assistant', parts: [] } as UIMessage],
    responseMessages: [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: id, toolName, input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: id,
            toolName,
            output: { type: 'text', value: BIG_OUTPUT },
          },
        ],
      },
    ] as ModelMessage[],
    step: {
      text: '',
      toolCalls: [{ toolCallId: id, toolName }],
      toolResults: [{ toolCallId: id, output: BIG_OUTPUT }],
    },
    finishReason: 'tool-calls',
  };
}

function finalStep(): ModelStepResult {
  return {
    uiMessages: [
      { id: 'asst-final', role: 'assistant', parts: [{ type: 'text', text: 'done' }] } as UIMessage,
    ],
    responseMessages: [{ role: 'assistant', content: 'done' }],
    step: { toolCalls: [], toolResults: [] },
    finishReason: 'stop',
  };
}

function ports(seen: ModelStepInput[], records: CompactionRecord[]): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => HISTORY, loadInboundAttachments: async () => [] },
    toolRegistry: {
      buildTools: async () => ({
        lookup: tool({
          description: 'look something up',
          inputSchema: z.object({}).strict(),
          execute: async () => BIG_OUTPUT,
        }),
      }),
    },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: {
      runModelStep: async (input) => {
        seen.push(input);
        return input.stepIndex < STEPS - 1 ? toolStep(input) : finalStep();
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
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [],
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
    costMeter: { recordModelUsage: async () => {} },
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    historySummarizer: { summarize: async () => '## Current Work\n- read the letters' },
    compactionLog: { record: async (entry) => void records.push(entry) },
  };
}

describe('the prefix changes only at a boundary (L2-5)', () => {
  it('stays append-only between compactions and compacts at the first preferred boundary', async () => {
    const seen: ModelStepInput[] = [];
    const records: CompactionRecord[] = [];
    const result = await runAgentTurn(
      {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        inputMessageId: 'msg-in-1',
        prompt: 'Go',
        hasAttachments: false,
        modelId: MODEL_ID,
        agentRunId: 'run-1',
      },
      ports(seen, records),
      { compaction: { contextLimitTokens: 100_000, triggerTokens: 20_000, retainTokens: 4_000 } }
    );
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(STEPS);
    const compacted = seen.findIndex((step) =>
      String(step.messages[0]?.content).startsWith(SUMMARY_OPEN)
    );
    // The step after the file was written, and not before.
    expect(compacted).toBe(WRITE_STEP + 1);
    for (let index = 1; index < seen.length; index += 1) {
      const before = seen[index - 1]?.messages ?? [];
      const after = seen[index]?.messages ?? [];
      const appended = JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before);
      // Byte-identical growth everywhere except the one compaction.
      expect({ index, appended }).toEqual({ index, appended: index !== compacted });
    }
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ trigger: 'boundary', stepIndex: WRITE_STEP });
  });

  it('logs a compaction only once its step has committed (R NIT 1)', async () => {
    const seen: ModelStepInput[] = [];
    const records: CompactionRecord[] = [];
    const base = ports(seen, records);
    const durability = base.turnDurability;
    // The process dies between building the compacted checkpoint and committing it.
    const crashing: RunAgentTurnPorts = {
      ...base,
      turnDurability: {
        ...durability,
        commitModelAttempt: async (input) => {
          if (input.nextCheckpoint.stepIndex === WRITE_STEP + 1) throw new Error('crash');
          return durability.commitModelAttempt(input);
        },
      },
    };
    const result = await runAgentTurn(
      {
        agentId: 'agent-1',
        conversationId: 'conv-1',
        inputMessageId: 'msg-in-1',
        prompt: 'Go',
        hasAttachments: false,
        modelId: MODEL_ID,
        agentRunId: 'run-1',
      },
      crashing,
      { compaction: { contextLimitTokens: 100_000, triggerTokens: 20_000, retainTokens: 4_000 } }
    );
    expect(result.ok).toBe(false);
    // The compaction never became durable, so the Log has no line for it.
    expect(records).toEqual([]);
  });
});
