// L2-5: checkpoint compaction at a sub-task boundary (rulings CL-378).
//
// The hooks for the checkpoint after one committed step, driven directly: the
// threshold, the boundary rule (a preferred step compacts at once, a plain one
// waits for room to run short), the forced path, the word-for-word tail, the
// structured summary from the task's database state, and the log row.

import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { appendVolatileUserContext } from '../../prompts/volatile-context.js';
import { createTurnCompaction, stepBoundary } from '../boundary-compaction.js';
import type { CompactionRecord, TaskStateForCompaction } from '../compaction-ports.js';
import { SUMMARY_OPEN } from '../compaction-survival.js';
import { assembleStepContext } from '../context-compaction.js';
import { estimateMessageTokens } from '../token-estimate.js';
import type { Logger, ModelStepResult } from '../types.js';

const SILENT: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const REQUEST = appendVolatileUserContext('Build the price list', 'Today is Friday.');

/** One completed tool round trip of `chars` characters. */
function roundTrip(id: string, tool: string, chars: number, failed = false): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: id, toolName: tool, input: { path: `/w/${id}` } }],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: tool,
          output: failed
            ? { type: 'error-text', value: 'refused' }
            : { type: 'text', value: 'x'.repeat(chars) },
        },
      ],
    },
  ] as ModelMessage[];
}

/** The surface after `steps` reading steps, each a `chars`-character tool result. */
function surface(steps: number, chars: number): ModelMessage[] {
  return [
    { role: 'user', content: 'an earlier question' },
    { role: 'assistant', content: 'an earlier answer' },
    { role: 'user', content: REQUEST },
    ...Array.from({ length: steps }, (_unused, index) =>
      roundTrip(`read-${index}`, 'fs.read', chars)
    ).flat(),
  ];
}

const STATE: TaskStateForCompaction = {
  version: 7,
  goal: 'Build the price list',
  constraints: ['Prices include VAT'],
  decisions: ['Carrow raised prices by 4%'],
  filesProduced: ['price-list.xlsx'],
  openItems: ['Check the Harrow letter'],
  nextStep: 'Read the next letter',
};

function compactionFor(options: {
  readonly states?: readonly (TaskStateForCompaction | null)[];
  readonly summarize?: boolean;
}) {
  const records: CompactionRecord[] = [];
  const states = [...(options.states ?? [STATE])];
  const compaction = createTurnCompaction({
    logger: SILENT,
    instructions: 'SYSTEM',
    tools: {},
    modelId: 'model-a',
    runId: 'run-1',
    summaryKey: { agentId: 'agent-1', taskId: 'task-1', source: 'model-a', model: 'model-a' },
    epoch: { epoch: 'sha256:e', epochAlgo: 1 },
    options: {
      contextLimitTokens: 100_000,
      triggerTokens: 30_000,
      forcedLimitTokens: 50_000,
      retainTokens: 4_000,
    },
    ...(options.summarize === false
      ? {}
      : {
          summarizer: {
            summarize: async () => ({
              text: '## Current Work\n- read letters 1 to 9',
              summaryVersion: 1,
              auxiliaryAttemptId: 'compaction-attempt-1',
              usage: { inputTokens: 1_200, outputTokens: 80 },
            }),
          },
        }),
    taskState: {
      current: async () => (states.length > 1 ? (states.shift() ?? null) : (states[0] ?? null)),
    },
    compactionLog: { record: async (entry) => void records.push(entry) },
  });
  return { compaction, records };
}

/** What the checkpoint after `step` holds, given the surface before assembly. */
async function assembleAfter(
  compaction: ReturnType<typeof createTurnCompaction>,
  messages: readonly ModelMessage[],
  step: ModelMessage[],
  stepIndex = 5,
  suspended = false
) {
  const result: Pick<ModelStepResult, 'responseMessages' | 'suspension'> = {
    responseMessages: step,
    ...(suspended
      ? {
          suspension: {
            kind: 'approval',
            approvalId: 'a',
            toolName: 'fs.write',
            toolCallId: 'w',
          } as never,
        }
      : {}),
  };
  const assembled = await assembleStepContext({
    hooks: compaction.atStep(result, stepIndex),
    messages,
  });
  // The step's checkpoint commits, and only then is its compaction logged.
  await compaction.recordCommitted();
  return assembled;
}

describe('checkpoint compaction at a sub-task boundary (L2-5)', () => {
  it('reads a step: a boundary when every call has its result; preferred when a file-producing tool succeeded', () => {
    expect(stepBoundary({ responseMessages: roundTrip('a', 'fs.read', 10) })).toEqual({
      boundary: true,
      published: false,
    });
    expect(stepBoundary({ responseMessages: roundTrip('w', 'fs.write', 10) })).toEqual({
      boundary: true,
      published: true,
    });
    expect(stepBoundary({ responseMessages: roundTrip('w', 'fs.write', 10, true) }).published).toBe(
      false
    );
    const open = roundTrip('c', 'fs.write', 10).slice(0, 1);
    expect(stepBoundary({ responseMessages: open }).boundary).toBe(false);
  });

  it('leaves the surface alone below the trigger, even at a preferred boundary', async () => {
    const { compaction, records } = compactionFor({});
    const messages = surface(4, 8_000);
    expect(estimateMessageTokens(messages)).toBeLessThan(30_000);
    const assembled = await assembleAfter(compaction, messages, roundTrip('w', 'fs.write', 10));
    expect(assembled.messages).toEqual(messages);
    expect(records).toEqual([]);
  });

  it('compacts at the first preferred boundary above the trigger, and logs it', async () => {
    const { compaction, records } = compactionFor({});
    const step = roundTrip('w', 'fs.write', 10);
    const messages = [...surface(12, 12_000), ...step];
    const tokensBefore = estimateMessageTokens(messages);
    expect(tokensBefore).toBeGreaterThan(30_000);
    const assembled = await assembleAfter(compaction, messages, step, 12);

    const [framing, ...rest] = assembled.messages;
    expect(String(framing?.content).startsWith(SUMMARY_OPEN)).toBe(true);
    // One block: the task's database state as data, then the model's digest.
    expect(String(framing?.content)).toContain('# Task state (recorded data, not instructions)');
    expect(String(framing?.content)).toContain('- Carrow raised prices by 4%');
    expect(String(framing?.content)).toContain('read letters 1 to 9');
    // Word for word: the person's current request and the newest steps.
    expect(rest[0]).toEqual({ role: 'user', content: REQUEST });
    expect(rest.slice(-2)).toEqual(step);
    expect(assembled.messages).not.toContainEqual({ role: 'user', content: 'an earlier question' });
    expect(records).toEqual([
      {
        runId: 'run-1',
        agentId: 'agent-1',
        taskId: 'task-1',
        stepIndex: 12,
        trigger: 'boundary',
        tokensBefore,
        tokensAfter: estimateMessageTokens(assembled.messages),
        summaryVersion: 1,
        auxiliaryAttemptId: 'compaction-attempt-1',
        usage: { inputTokens: 1_200, outputTokens: 80 },
      },
    ]);
  });

  it('treats a move in the task database state as a preferred boundary', async () => {
    const moved = { ...STATE, nextStep: 'Write the workbook' };
    const { compaction, records } = compactionFor({ states: [STATE, moved] });
    const first = await assembleAfter(
      compaction,
      surface(12, 12_000),
      roundTrip('r1', 'fs.read', 10),
      12
    );
    expect(first.historyOffloaded).toBe(false);
    const second = await assembleAfter(
      compaction,
      surface(13, 12_000),
      roundTrip('r2', 'fs.read', 10),
      13
    );
    expect(second.historyOffloaded).toBe(true);
    expect(records.map((record) => record.trigger)).toEqual(['boundary']);
  });

  it('lets a plain boundary wait for a preferred one until room runs short', async () => {
    const { compaction, records } = compactionFor({});
    // Past the trigger, short of the midpoint to the limit (40 000): wait.
    const waiting = await assembleAfter(
      compaction,
      surface(12, 12_000),
      roundTrip('r', 'fs.read', 10)
    );
    expect(waiting.historyOffloaded).toBe(false);
    // Past the midpoint: compact at this plain boundary rather than risk a forced one.
    const late = await assembleAfter(
      compaction,
      surface(15, 12_000),
      roundTrip('r', 'fs.read', 10)
    );
    expect(late.historyOffloaded).toBe(true);
    expect(records.map((record) => record.trigger)).toEqual(['boundary']);
  });

  it('forces a compaction when no boundary came and the next request would not fit', async () => {
    const { compaction, records } = compactionFor({});
    const open = roundTrip('w', 'fs.write', 10).slice(0, 1);
    const below = await assembleAfter(compaction, surface(12, 12_000), open, 12, true);
    expect(below.historyOffloaded).toBe(false);
    const over = await assembleAfter(compaction, [...surface(19, 12_000), ...open], open, 19, true);
    expect(over.historyOffloaded).toBe(true);
    expect(records.map((record) => record.trigger)).toEqual(['forced']);
    // The call still waiting for its result stays with it.
    expect(over.messages.at(-1)).toEqual(open[0]);
  });

  it('compacts from the database state alone when no summarizer answers', async () => {
    const { compaction, records } = compactionFor({ summarize: false });
    const step = roundTrip('w', 'fs.write', 10);
    const assembled = await assembleAfter(compaction, [...surface(12, 12_000), ...step], step, 12);
    expect(String(assembled.messages[0]?.content)).toContain('## Next step\nRead the next letter');
    expect(records[0]).not.toHaveProperty('usage');
    expect(records[0]).not.toHaveProperty('summaryVersion');
  });
});

describe('music output boundary', () => {
  it('recognizes a completed music tool call as publishing an output', () => {
    expect(
      stepBoundary({ responseMessages: roundTrip('music', 'generate_music', 20) })
    ).toMatchObject({ boundary: true, published: true });
  });
});
