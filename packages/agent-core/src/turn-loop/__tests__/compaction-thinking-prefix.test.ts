// HIST-1 (from the #460 probe). Claude Opus 5.5 binds each replayed thinking
// block to the exact history before it ("preserved thinking"): a block may be
// replayed only under the prefix it was produced with, or not at all. The same
// prefix is what the prompt cache matches.
//
// A compaction replaces the history with a summary and keeps the recent tail
// word for word. The tail's thinking was produced under the history the summary
// replaces, so it goes: both compaction arms (the overflow net and the
// sub-task boundary) send the tail without reasoning, and from there the
// surface only grows at the end again.

import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { appendVolatileUserContext } from '../../prompts/volatile-context.js';
import {
  type BoundaryCompactionState,
  boundaryCompactionHooks,
  createTurnCompaction,
} from '../boundary-compaction.js';
import { assembleStepContext } from '../context-compaction.js';
import type { HistorySummarizerPort } from '../history-summarizer.js';
import {
  createTurnCompactionHooks,
  type MutableCompactionSurface,
  type TurnCompactionInput,
} from '../turn-compaction.js';
import { carryTurnContext } from '../turn-context-carry.js';

const summarizer: HistorySummarizerPort = { summarize: async () => 'SUMMARY' };
const logger = { info: () => {}, warn: () => {}, error: () => {} };

const reasoning = (signature: string) => ({
  type: 'reasoning' as const,
  text: '',
  providerOptions: { amazonBedrock: { signature } },
});

const hasReasoning = (messages: readonly ModelMessage[]) =>
  messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === 'reasoning')
  );

function older(count: number): ModelMessage[] {
  return Array.from({ length: count }, (_unused, index) =>
    index % 2 === 0
      ? {
          role: 'user',
          content: `lead ${index}: Harbour Cafe, weekly deep clean ${'q'.repeat(300)}`,
        }
      : { role: 'assistant', content: `noted lead ${index} ${'a'.repeat(300)}` }
  );
}

/** One tool step: the model's call (with its signed thinking) and the result. */
function toolStep(id: string, toolName: string, output: string): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [
        reasoning(`sig-${id}`),
        { type: 'tool-call', toolCallId: id, toolName, input: { path: `${id}.md` } },
      ],
    },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: id, toolName, output: { type: 'text', value: output } },
      ],
    },
  ];
}

const request: ModelMessage = {
  role: 'user',
  content: appendVolatileUserContext(
    'Write the leads sheet for the cleaning round.',
    'Clock: Monday 09:00'
  ) as string,
};

function compactionInput(options: TurnCompactionInput['options']): TurnCompactionInput {
  return {
    logger,
    instructions: 'SYSTEM PROMPT',
    tools: {},
    modelId: 'global.anthropic.claude-opus-5-5',
    runId: 'run-1',
    summaryKey: { agentId: 'agent-1', source: 'bedrock', model: 'opus' },
    summarizer,
    epoch: { epoch: 'sha256:epoch-a', epochAlgo: 1 },
    options,
  };
}

const BOUNDARY_OPTIONS = {
  contextLimitTokens: 40_000,
  triggerTokens: 2_000,
  forcedLimitTokens: 30_000,
  retainTokens: 400,
} as const;

/** One checkpoint build, the way the turn loop runs it after a committed step. */
async function checkpointAfter(
  compaction: ReturnType<typeof createTurnCompaction>,
  surface: readonly ModelMessage[],
  step: readonly ModelMessage[],
  stepIndex: number
): Promise<{ readonly offloaded: boolean; readonly next: readonly ModelMessage[] }> {
  const assembled = await assembleStepContext({
    hooks: compaction.atStep({ responseMessages: [...step] }, stepIndex),
    messages: surface,
  });
  return {
    offloaded: assembled.historyOffloaded,
    next: carryTurnContext(surface, assembled.messages),
  };
}

describe('compaction and replayed thinking (HIST-1)', () => {
  it('overflow net: sends the kept tail without its thinking', async () => {
    const messages = [
      ...older(400),
      { role: 'user', content: 'Build the booking page.' } satisfies ModelMessage,
      ...toolStep('call-7', 'fs.list', 'index.html'),
    ];
    const compaction = createTurnCompactionHooks(
      compactionInput({ contextLimitTokens: 20_000, retainTokens: 400 })
    );

    const assembled = await assembleStepContext({ hooks: compaction.hooks, messages });

    expect(assembled.historyOffloaded).toBe(true);
    expect(hasReasoning(assembled.messages)).toBe(false);
    // The tool call and its result are kept word for word.
    expect(JSON.stringify(assembled.messages)).toContain('"toolCallId":"call-7"');
  });

  it('boundary: a preferred boundary keeps the tail and the request, without thinking', async () => {
    const step2 = toolStep('c2', 'fs.write', 'written');
    const surface = [...older(200), request, ...toolStep('c1', 'fs.list', 'leads.csv'), ...step2];
    const compaction = createTurnCompaction(compactionInput(BOUNDARY_OPTIONS));

    const { offloaded, next } = await checkpointAfter(compaction, surface, step2, 2);

    expect(offloaded).toBe(true);
    expect(hasReasoning(next)).toBe(false);
    const text = JSON.stringify(next);
    expect(text).toContain('Write the leads sheet');
    expect(text).toContain('"toolCallId":"c1"');
    expect(text).toContain('"toolCallId":"c2"');
  });

  it('boundary: the forced arm (no boundary, no room) strips the tail the same way', async () => {
    // The step's call has no result yet: no boundary, so only the forced arm compacts.
    const [call] = toolStep('c2', 'fs.read', 'unused');
    if (call === undefined) throw new Error('expected the call');
    const surface = [...older(200), request, ...toolStep('c1', 'fs.list', 'leads.csv'), call];
    const compaction = createTurnCompaction(
      compactionInput({ ...BOUNDARY_OPTIONS, forcedLimitTokens: 3_000 })
    );

    const { offloaded, next } = await checkpointAfter(compaction, surface, [call], 2);

    expect(offloaded).toBe(true);
    expect(hasReasoning(next)).toBe(false);
    expect(JSON.stringify(next.at(-1))).toContain('"toolCallId":"c2"');
  });

  it('boundary: drops a thinking-only message, and the next boundary starts after the new surface', async () => {
    const thinkingOnly: ModelMessage = { role: 'assistant', content: [reasoning('sig-alone')] };
    const step2 = toolStep('c2', 'fs.write', 'written');
    const surface = [...older(200), request, thinkingOnly, ...step2];
    const input = compactionInput(BOUNDARY_OPTIONS);
    const state: BoundaryCompactionState = {
      lastBoundaryLength: null,
      lastTaskStateKey: null,
      pendingRecord: null,
    };

    const assembled = await assembleStepContext({
      hooks: boundaryCompactionHooks({
        input,
        surface: createTurnCompactionHooks(input).surface as MutableCompactionSurface,
        state,
        step: { responseMessages: step2 },
        stepIndex: 2,
      }),
      messages: surface,
    });

    expect(assembled.historyOffloaded).toBe(true);
    expect(JSON.stringify(assembled.messages)).not.toContain('sig-alone');
    // The next step's first message lands at this index: the boundary it starts from.
    expect(state.lastBoundaryLength).toBe(assembled.messages.length);
  });

  it('boundary: the step after a compaction is a byte-for-byte append of the compacted surface', async () => {
    const step2 = toolStep('c2', 'fs.write', 'written');
    const surface = [...older(200), request, ...toolStep('c1', 'fs.list', 'leads.csv'), ...step2];
    const compaction = createTurnCompaction(compactionInput(BOUNDARY_OPTIONS));
    const compacted = (await checkpointAfter(compaction, surface, step2, 2)).next;

    // Step 3 thought under `compacted`; its thinking is replayed from here on.
    const step3 = toolStep('c3', 'fs.read', 'leads.md');
    const after = await checkpointAfter(compaction, [...compacted, ...step3], step3, 3);

    expect(after.offloaded).toBe(false);
    expect(JSON.stringify(after.next)).toBe(JSON.stringify([...compacted, ...step3]));
    expect(JSON.stringify(after.next)).toContain('sig-c3');
  });
});
