import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

// Wave 1 tracer rob-t01: a background task streamed one `fs.write_sheet` call
// for a 365-row order book, and the run's durable stream refused the chunk that
// carried the tool input. The attempt ended "durable stream refused a chunk"
// with no rule named, and the task settled outcome_unknown. These tests stream
// the same shape of call — a sheet the size of a real one — through the real
// step runner into the in-memory durable store, which enforces the protocol's
// chunk schema exactly as the runtime coordinator does.

const MODEL_ID = 'test/model';
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;

const input: RunAgentTurnInput = {
  agentId: 'agent-1',
  conversationId: 'conv-1',
  inputMessageId: 'input-1',
  prompt: 'Build the order book.',
  hasAttachments: false,
  modelId: MODEL_ID,
  agentRunId: 'run-1',
};

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

type Cell = string | number | { readonly formula: string };

/** A wholesale order book like the tracer's CSV: order, date, customer, product, price, qty, total. */
function orderRows(count: number): Cell[][] {
  const rows: Cell[][] = [['Order', 'Date', 'Customer', 'Product', 'Unit price', 'Qty', 'Total']];
  for (let index = 0; index < count; index += 1) {
    const row = index + 2;
    rows.push([
      `W${1001 + index}`,
      `${String((index % 28) + 1).padStart(2, '0')}/07/2026`,
      index % 2 === 0 ? 'Harbour Cafe' : 'Mill Street Grocer',
      index % 3 === 0 ? 'Cinnamon buns (6)' : 'Seeded rye',
      9.8,
      (index % 5) + 1,
      { formula: `E${row}*F${row}` },
    ]);
  }
  return rows;
}

/** The provider streams the argument text in small deltas, as Bedrock does. */
function toolCallStream(args: string): LanguageModelV4StreamPart[] {
  const deltas: LanguageModelV4StreamPart[] = [];
  for (let offset = 0; offset < args.length; offset += 4_096) {
    deltas.push({
      type: 'tool-input-delta',
      id: 'call-1',
      delta: args.slice(offset, offset + 4_096),
    });
  }
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id: 'call-1', toolName: 'write_sheet' },
    ...deltas,
    { type: 'tool-input-end', id: 'call-1' },
    { type: 'tool-call', toolCallId: 'call-1', toolName: 'write_sheet', input: args },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
  ];
}

function answerStream(): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: 'Done.' },
    { type: 'text-end', id: 'answer' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
  ];
}

interface WriteArgs {
  readonly path: string;
  readonly rows?: Cell[][];
  readonly contents?: string;
}

/**
 * One `write` tool (a sheet's rows or a file's contents), and a model whose
 * first generation is `firstStream` — by default one call carrying `args` — and
 * whose second answers.
 */
function harness(
  args: WriteArgs,
  firstStream = toolCallStream(JSON.stringify(args)),
  output: (received: WriteArgs) => unknown = () => ({ ok: true })
) {
  const written: WriteArgs[] = [];
  const durability = createInMemoryTurnDurability();
  const tools = {
    write_sheet: tool({
      description: 'Write a workbook or a file.',
      inputSchema: z.object({
        path: z.string(),
        rows: z
          .array(z.array(z.union([z.string(), z.number(), z.object({ formula: z.string() })])))
          .optional(),
        contents: z.string().optional(),
      }),
      execute: async (received) => {
        written.push(received as WriteArgs);
        return output(received as WriteArgs);
      },
    }),
  };
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls += 1;
      const chunks = calls === 1 ? firstStream : answerStream();
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const ports: RunAgentTurnPorts = {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => tools },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: createAiSdkModelStepRunner({ resolveModel: () => model }),
    providerDescriptor: {
      describe: async ({ modelId }) => ({
        providerId: 'openai',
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
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
    },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ok(NO_REDACTION_RECEIPT) },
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
  };
  return { durability, ports, written };
}

function publicInputs(run: ReturnType<typeof harness>): unknown[] {
  return run.durability.chunks.flatMap(({ chunk }) =>
    chunk.type === 'tool-input-available' ? [chunk.input] : []
  );
}

function publicDeltas(run: ReturnType<typeof harness>): string[] {
  return run.durability.chunks.flatMap(({ chunk }) =>
    chunk.type === 'tool-input-delta' ? [chunk.inputTextDelta] : []
  );
}

describe('a large tool input through the durable stream', () => {
  it.each([
    // Over the 64 KiB single-string rule the synthesized delta carries.
    ['a 1,200-row sheet (about 100 KB of arguments)', 1_200],
    // Under 64 KiB, but over the 256-item array rule of a public payload.
    ['a 365-row sheet like the tracer order book', 365],
  ])('%s runs the tool with every row and finishes the turn', async (_label, count) => {
    const rows = orderRows(count);
    const run = harness({ path: 'orders.xlsx', rows });
    const result = await runAgentTurn(input, run.ports);

    expect(run.durability.attempts.map((attempt) => attempt.reason ?? attempt.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(result.ok).toBe(true);
    // The tool received the whole sheet, not the transcript's copy of it.
    expect(run.written).toEqual([{ path: 'orders.xlsx', rows }]);
  });

  it('shows the transcript a plain marker in place of rows it cannot carry', async () => {
    const run = harness({ path: 'orders.xlsx', rows: orderRows(365) });
    await runAgentTurn(input, run.ports);

    const [shown] = publicInputs(run);
    expect(shown).toEqual({
      path: 'orders.xlsx',
      rows: expect.stringMatching(/^\[not shown here: [\d.]+ KB\]$/),
    });
    // The replayed argument is the same bounded input, whole.
    expect(JSON.parse(publicDeltas(run).join(''))).toEqual(shown);
  });

  it('writes a 100 KB file in full', async () => {
    const contents = '<p>Opening hours</p>\n'.repeat(5_000);
    expect(contents.length).toBeGreaterThan(100_000);
    const run = harness({ path: 'site/index.html', contents });
    const result = await runAgentTurn(input, run.ports);

    expect(result.ok).toBe(true);
    expect(run.written).toEqual([{ path: 'site/index.html', contents }]);
  });

  it('keeps an 88 KB sheet whole in the transcript, in deltas the stream accepts', async () => {
    // 200 rows of long notes: over the 64 KiB a single delta may carry, but
    // inside the payload rules, so nothing is summarised.
    const note = 'Delivered to the side door before seven; invoice left with the manager. '.repeat(
      6
    );
    const rows: Cell[][] = Array.from({ length: 200 }, (_, index) => [
      `W${1001 + index}`,
      note,
      9.8,
    ]);
    const args = { path: 'notes.xlsx', rows };
    expect(JSON.stringify(args).length).toBeGreaterThan(80_000);
    const run = harness(args);
    const result = await runAgentTurn(input, run.ports);

    expect(result.ok).toBe(true);
    expect(run.written).toEqual([args]);
    expect(publicInputs(run)).toEqual([args]);
    const deltas = publicDeltas(run);
    expect(deltas.length).toBeGreaterThan(1);
    expect(JSON.parse(deltas.join(''))).toEqual(args);
  });

  it('a tool that reads back 400 rows finishes the turn, and the model gets them all', async () => {
    // The live rerun of this fix: the job wrote its workbook, read it back with
    // `sheet.read`, and the 400-row OUTPUT broke the same payload rule. It is
    // under the 32 KB spill cap, so nothing bounded it before the stream did.
    const rows = Array.from({ length: 400 }, (_, index) => [`W${1001 + index}`, index]);
    const run = harness({ path: 'orders.xlsx' }, undefined, () => ({
      ok: true,
      rowCount: 401,
      rows,
    }));
    const result = await runAgentTurn(input, run.ports);

    expect(run.durability.attempts.map((attempt) => attempt.reason ?? attempt.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(result.ok).toBe(true);
    const outputs = run.durability.chunks.flatMap(({ chunk }) =>
      chunk.type === 'tool-output-available' ? [chunk.output] : []
    );
    expect(outputs).toEqual([
      { ok: true, rowCount: 401, rows: expect.stringMatching(/^\[not shown here: [\d.]+ KB\]$/) },
    ]);
    // The checkpoint the next generation reads keeps the full read.
    expect(JSON.stringify(run.durability.checkpoints.at(-1)?.messages)).toContain('W1400');
    expect(JSON.stringify(rows).length).toBeLessThan(32_000);
  });

  it('a chunk the stream refuses names the rule it broke', async () => {
    // One model text delta longer than a chunk may carry.
    const run = harness({ path: 'unused' }, [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: 'x'.repeat(70_000) },
      { type: 'text-end', id: 'answer' },
      { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
    ]);
    await runAgentTurn(input, run.ports);

    expect(run.durability.attempts.map((attempt) => attempt.reason)).toEqual([
      'durable stream refused a chunk: text-delta.delta: String must contain at most 65536 character(s)',
    ]);
  });
});
