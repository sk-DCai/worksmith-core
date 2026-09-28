// L2-3: a compaction in the MIDDLE of a run must not strip the turn's context.
//
// Driven through the real `runAgentTurn`, the way production reaches it: step 0
// writes a long answer and calls a tool; step 1's first dispatch is refused as a
// provider context overflow, the ONLY compaction left since L2-4 switched the
// threshold path off. The forced summary replaces the region holding the turn's
// newest user message, the one place recalled memory and a mentioned skill's
// body live since L2-3, and step 1 is retried on the compacted surface.

import { type ModelMessage, type ToolSet, tool, type UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type {
  TranscriptSummaryPort,
  TranscriptSummaryRecord,
} from '../../projection/transcript-summary-port.js';
import { ok } from '../../shared/result.js';
import { SUMMARY_OPEN } from '../compaction-survival.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { ModelDispatchError } from '../model-dispatch-error.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type {
  ModelStepInput,
  ModelStepResult,
  RunAgentTurnInput,
  RunAgentTurnPorts,
} from '../types.js';

const MODEL_ID = 'claude-sonnet-4-5';
const FACT = 'Saad prefers pnpm over npm.';
const SKILL_STEP = 'FINAL WORKFLOW STEP';
const TAG = 'WORKSMITH_TURN_CONTEXT';

/** A region worth condensing: the summary is far smaller than this. */
const LONG_ANSWER = 'context '.repeat(90_000);

function summaries(): TranscriptSummaryPort {
  const rows = new Map<string, TranscriptSummaryRecord>();
  return {
    async read() {
      return ok(rows.get('thread') ?? null);
    },
    async write(input) {
      rows.set('thread', {
        text: input.text,
        coversFromOrdinal: 0,
        coversToOrdinal: 1,
        algorithmVersion: input.algorithmVersion,
        epoch: input.epoch,
        epochAlgo: input.epochAlgo,
        createdAt: '2026-09-25T00:00:00.000Z',
        messagesAfterCoverage: 0,
      });
      return ok({ stored: true });
    },
  };
}

function ports(
  runModelStep: (input: ModelStepInput) => Promise<ModelStepResult>,
  durability = createInMemoryTurnDurability()
): RunAgentTurnPorts {
  const tools: ToolSet = {
    read_big: tool({
      description: 'read a large file',
      inputSchema: z.object({}).strict(),
      execute: async () => 'read',
    }),
  };
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => tools },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: { runModelStep },
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'anthropic',
        modelId,
        keyReference: 'keychain:provider:test',
        options: {},
      }),
    },
    turnDurability: durability,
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
    memoryRead: {
      recallDigest: async () => [{ kind: 'durable' as const, text: FACT, pinnedByUser: true }],
      search: async () => [],
    },
    memoryWrite: { upsert: async () => ok({ redaction: { applied: false, patterns: [] } }) },
    skillContext: {
      loadAvailableSkillsContext: async () => ({
        kind: 'verified-first-party' as const,
        skills: [
          {
            id: 'worksmith:planning',
            version: '1.0.0',
            contentHash: `sha256:${'a'.repeat(64)}`,
            body: `Plan carefully. ${SKILL_STEP}`,
          },
        ],
      }),
    },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
    costMeter: { recordModelUsage: async () => {} },
    artifactPromotion: {
      policy: { evaluate: () => ({ kind: 'skip', reason: 'noop' }) },
      promote: async () => ok(undefined),
      promoteRunOutputs: async () => ok({ promoted: 0, unchanged: 0, skipped: 0 }),
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    transcriptSummaries: summaries(),
    historySummarizer: { summarize: async () => '## Current Work\n- read the big file' },
  };
}

const turn: RunAgentTurnInput = {
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'msg-in-1',
  prompt: 'Summarise the big file',
  hasAttachments: false,
  modelId: MODEL_ID,
  agentRunId: 'run-1',
};

function answer(text: string): ModelStepResult {
  return {
    uiMessages: [
      { id: `asst-${text}`, role: 'assistant', parts: [{ type: 'text', text }] } as UIMessage,
    ],
    responseMessages: [{ role: 'assistant', content: text }],
    step: { text, toolCalls: [], toolResults: [] },
    finishReason: 'stop',
    usage: { inputTokens: 3, outputTokens: 2 },
  };
}

/** A long answer (step 0 only), then a call to `read_big`. */
async function readBig(input: ModelStepInput): Promise<ModelStepResult> {
  const id = `call-${input.stepIndex}`;
  const output = 'read';
  return {
    uiMessages: [{ id: 'asst-read', role: 'assistant', parts: [] }],
    responseMessages: [
      ...(input.stepIndex === 0 ? [{ role: 'assistant', content: LONG_ANSWER }] : []),
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: id, toolName: 'read_big', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: id,
            toolName: 'read_big',
            output: { type: 'text', value: String(output) },
          },
        ],
      },
    ] as ModelMessage[],
    step: {
      text: '',
      toolCalls: [{ toolCallId: id, toolName: 'read_big' }],
      toolResults: [{ toolCallId: id, output }],
    },
    finishReason: 'tool-calls',
    usage: { inputTokens: 3, outputTokens: 2 },
  };
}

/** Every turn-context block on a dispatched surface, as the raw text of each. */
function blocks(messages: readonly ModelMessage[]): string[] {
  return messages.flatMap((message) => {
    const text = JSON.stringify(message.content);
    return text.includes(`<${TAG}>`) ? [text.slice(text.indexOf(`<${TAG}>`))] : [];
  });
}

function blockText(messages: readonly ModelMessage[]): string {
  const found = messages
    .map((message) =>
      typeof message.content === 'string'
        ? message.content
        : (message.content as { type: string; text?: string }[])
            .map((part) => part.text ?? '')
            .join('')
    )
    .find((text) => text.includes(`<${TAG}>`));
  return found === undefined ? '' : found.slice(found.lastIndexOf('\n\nWorksmith context'));
}

/**
 * Step 0 calls a tool after a long answer. Step 1's first dispatch is refused as
 * over the context window; its retry, on the compacted surface, calls the tool
 * again, so step 2 also starts from that surface. `crashAt` throws on that step
 * instead, leaving the compacted checkpoint behind.
 */
function script(
  seen: ModelStepInput[],
  crashAt?: number
): (input: ModelStepInput) => Promise<ModelStepResult> {
  let refused = false;
  return async (input) => {
    seen.push(input);
    if (input.stepIndex === crashAt) {
      throw new ModelDispatchError('pre_acceptance', 'worker interrupted before provider accept');
    }
    if (input.stepIndex === 1 && !refused) {
      refused = true;
      const cause = Object.assign(new Error('context window exceeded'), {
        data: { error: { code: 'context_length_exceeded' } },
      });
      throw new ModelDispatchError('pre_acceptance', 'context window exceeded', cause);
    }
    return input.stepIndex < 2 ? readBig(input) : answer('done');
  };
}

describe('the turn context survives a mid-run compaction (L2-3)', () => {
  it('keeps recalled memory and a mentioned skill body, byte for byte and exactly once', async () => {
    const seen: ModelStepInput[] = [];
    const warnings: string[] = [];
    const base = ports(script(seen));
    const result = await runAgentTurn(turn, {
      ...base,
      logger: { ...base.logger, warn: (message) => warnings.push(message) },
    });
    expect(result.ok).toBe(true);
    // Step 0, step 1 (refused), step 1 again on the compacted surface, step 2.
    const [first, , compacted] = seen;
    if (first === undefined || compacted === undefined) throw new Error('expected the retry');
    expect(compacted.stepIndex).toBe(1);
    expect(warnings).toContain('context compaction forced by a provider overflow');
    // The retry really was compacted: it opens on the summary framing, and the
    // person's message is gone from the surface.
    expect(JSON.stringify(compacted.messages[0]?.content)).toContain(SUMMARY_OPEN);
    expect(JSON.stringify(compacted.messages)).not.toContain('Summarise the big file');
    expect(blocks(compacted.messages)).toHaveLength(1);
    expect(blockText(compacted.messages)).toContain(FACT);
    expect(blockText(compacted.messages)).toContain(SKILL_STEP);
    // Not re-rendered: the very bytes the turn was prepared with.
    expect(blockText(compacted.messages)).toBe(blockText(first.messages));
  });

  it('still has it after a crash and resume from the compacted checkpoint', async () => {
    const durability = createInMemoryTurnDurability();
    const seen: ModelStepInput[] = [];
    const crashed = await runAgentTurn(turn, ports(script(seen, 2), durability), {
      maxModelAttempts: 1,
    });
    expect(crashed.ok).toBe(false);
    const resumed: ModelStepInput[] = [];
    const finished = await runAgentTurn(turn, ports(script(resumed), durability));
    expect(finished.ok).toBe(true);
    const step = resumed[0];
    if (step === undefined) throw new Error('expected the resumed step');
    expect(step.stepIndex).toBe(2);
    expect(JSON.stringify(step.messages[0]?.content)).toContain(SUMMARY_OPEN);
    expect(blocks(step.messages)).toHaveLength(1);
    expect(blockText(step.messages)).toBe(blockText(seen[0]?.messages ?? []));
  });

  it('a routing hint rides inside the block for the whole turn; only step 0 is forced (L1-1, #460 F2)', async () => {
    const HINT = 'Routing note: start a task agent for it with start_task.';
    const seen: ModelStepInput[] = [];
    const result = await runAgentTurn(
      { ...turn, routingHint: HINT, firstStepTool: 'start_task' },
      ports(script(seen))
    );
    expect(result.ok).toBe(true);
    // Step 0, step 1 (refused as an overflow), step 1 again on the compacted surface.
    const [first, second, compacted] = seen;
    if (first === undefined || second === undefined || compacted === undefined)
      throw new Error('expected three steps');
    // Step 0: one block, and the hint is inside it exactly once.
    expect(blocks(first.messages)).toHaveLength(1);
    expect(blockText(first.messages).split(HINT)).toHaveLength(2);
    expect(first.forcedToolName).toBe('start_task');
    // Once step 0 has sealed, the hint stays in the history it was sent in
    // (append-only: Opus 5.5 binds thinking to that prefix), exactly once, also
    // in the block a mid-run compaction re-attaches; only the forcing ends.
    for (const later of [second, compacted]) {
      expect(blockText(later.messages).split(HINT)).toHaveLength(2);
      expect(later.forcedToolName).toBeUndefined();
    }
    expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(
      JSON.stringify(first.messages)
    );
    expect(JSON.stringify(compacted.messages[0]?.content)).toContain(SUMMARY_OPEN);
    expect(blockText(compacted.messages)).toContain(FACT);
  });
});
