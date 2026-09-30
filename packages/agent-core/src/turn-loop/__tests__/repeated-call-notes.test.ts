// RG-1: an agent that keeps making the SAME tool call is told so, through a
// real turn (runAgentTurn + the AI-SDK step runner + a scripted model). The
// invoice baseline (inv-t02) made one inspect_output call 58 times with the same
// input and the same result until the step limit ended the run.

import type { LanguageModelV4Prompt, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { type ModelMessage, simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { createInMemoryCostMeter } from '../../cost/cost-meter.js';
import { ok } from '../../shared/result.js';
import { buildInspectTools } from '../../tools/inspect/inspect-tools.js';
import {
  createToolOutputImageStore,
  INSPECT_OUTPUT_TOOL_NAME,
} from '../../tools/inspect/tool-output-images.js';
import { createAiSdkModelStepRunner } from '../ai-sdk-model-step-runner.js';
import { createInMemoryToolLifecycle } from '../in-memory-tool-lifecycle.js';
import { createInMemoryTurnDurability } from '../in-memory-turn-durability.js';
import { withRepeatedCallNotes } from '../repeated-call-notes.js';
import { runAgentTurn } from '../run-agent-turn.js';
import type { RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const CALLS = 58;
const NOTE = /already made this exact call/u;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7, 7]);
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

function step(chunks: LanguageModelV4StreamPart[], finish: 'tool-calls' | 'stop') {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...chunks,
        { type: 'finish' as const, finishReason: { unified: finish, raw: undefined }, usage },
      ],
    }),
  };
}

interface Script {
  /** The file the model asks about on call `n` (1-based). */
  readonly pathFor: (n: number) => string;
  /** The page count the tool reports on call `n`: a stand-in for a changing result. */
  readonly pagesFor: (n: number) => number;
}

/** A turn whose model calls inspect_output {@link CALLS} times, then answers. */
async function runLoopingTurn(script: Script) {
  const prompts: LanguageModelV4Prompt[] = [];
  let inspected = 0;
  const model = new MockLanguageModelV4({
    doStream: async (call) => {
      prompts.push(call.prompt);
      const n = prompts.length;
      if (n > CALLS) {
        return step(
          [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'The total is 7,305.82 EUR.' },
            { type: 'text-end', id: 't' },
          ],
          'stop'
        );
      }
      return step(
        [
          {
            type: 'tool-call',
            toolCallId: `call-${String(n)}`,
            toolName: INSPECT_OUTPUT_TOOL_NAME,
            input: JSON.stringify({ path: script.pathFor(n) }),
          },
        ],
        'tool-calls'
      );
    },
  });
  const images = createToolOutputImageStore();
  const tools = buildInspectTools({
    port: {
      inspect: async () => {
        inspected += 1;
        return {
          kind: 'images',
          name: 'invoice.pdf',
          fileKind: 'pdf',
          pageCount: script.pagesFor(inspected),
          images: [
            { mediaType: 'image/png', data: PNG, width: 900, height: 1200, caption: 'page 1' },
          ],
        };
      },
    },
    runId: 'run-1',
    imageInput: true,
    images,
    grants: [],
  });
  const durability = createInMemoryTurnDurability();
  const ports: RunAgentTurnPorts = {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => tools },
    timelineProjection: { writeMessageTimeline: async () => ok(undefined) },
    modelStepRunner: createAiSdkModelStepRunner({
      resolveModel: () => model,
      toolOutputImages: images,
    }),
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
  };
  const result = await runAgentTurn(
    {
      agentId: 'agent-1',
      conversationId: 'conv-1',
      inputMessageId: 'input-1',
      prompt: 'Read the scanned invoice and tell me the total.',
      hasAttachments: false,
      modelId: MODEL_ID,
      agentRunId: 'run-1',
    },
    ports
  );
  return { result, prompts, durability };
}

/** Which calls' results carried the note in the model's last request, by call number. */
function notedCalls(prompts: readonly LanguageModelV4Prompt[]): number[] {
  const last = prompts.at(-1) ?? [];
  return last.flatMap((message) =>
    message.role === 'tool'
      ? message.content.flatMap((part) =>
          part.type === 'tool-result' && NOTE.test(JSON.stringify(part.output))
            ? [Number(part.toolCallId.replace('call-', ''))]
            : []
        )
      : []
  );
}

describe('a repeated identical tool call', () => {
  it(`carries the note from the 3rd of ${String(CALLS)} identical inspect_output calls`, async () => {
    const { result, prompts, durability } = await runLoopingTurn({
      pathFor: () => '/w/invoice.pdf',
      pagesFor: () => 2,
    });
    expect(result.ok).toBe(true);
    expect(prompts).toHaveLength(CALLS + 1);
    expect(notedCalls(prompts)).toEqual(Array.from({ length: CALLS - 2 }, (_, i) => i + 3));
    // The request right after the 2nd call has no note; the one after the 3rd does.
    expect(JSON.stringify(prompts[2])).not.toMatch(NOTE);
    expect(JSON.stringify(prompts[3])).toMatch(NOTE);
    // A note for the model only: the call is recorded exactly as it ran.
    expect(JSON.stringify(durability.checkpoints)).not.toMatch(NOTE);
  });

  it('counts each input on its own when two identical calls alternate', async () => {
    const { prompts } = await runLoopingTurn({
      pathFor: (n) => (n % 2 === 1 ? '/w/invoice.pdf' : '/w/receipt.pdf'),
      pagesFor: () => 2,
    });
    // Each file's 3rd identical call is call 5 and call 6.
    expect(notedCalls(prompts)).toEqual(Array.from({ length: CALLS - 4 }, (_, i) => i + 5));
  });

  it('carries no note when the result changes between calls', async () => {
    const { prompts } = await runLoopingTurn({
      pathFor: () => '/w/invoice.pdf',
      pagesFor: (n) => n,
    });
    expect(prompts).toHaveLength(CALLS + 1);
    expect(notedCalls(prompts)).toEqual([]);
  });

  it('carries no note when the input differs between calls', async () => {
    const { prompts } = await runLoopingTurn({
      pathFor: (n) => `/w/invoice-${String(n)}.pdf`,
      pagesFor: () => 2,
    });
    expect(prompts).toHaveLength(CALLS + 1);
    expect(notedCalls(prompts)).toEqual([]);
  });
});

// INSPECT-IMG-1: "or try something different" was read as "look again with
// other options" (inv-t02 r1). A repeated look says to use what was seen.
describe('the note on a repeated look', () => {
  it('says the picture is unchanged and to use what was already seen', async () => {
    const { prompts } = await runLoopingTurn({
      pathFor: () => '/w/invoice.pdf',
      pagesFor: () => 2,
    });
    const last = JSON.stringify(prompts.at(-1));
    expect(last).toContain('Looking again shows the same picture');
    expect(last).toContain('Use what you already saw and wrote down');
    expect(last).not.toContain('try something different');
  });

  it('keeps the general note for every other tool', () => {
    const call = (n: number): ModelMessage[] => [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: `c-${String(n)}`,
            toolName: 'check_booking',
            input: { customer: 'Harbour Cafe', date: '2026-10-06' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: `c-${String(n)}`,
            toolName: 'check_booking',
            output: { type: 'text', value: 'free at 09:00 and 14:00' },
          },
        ],
      },
    ];
    const noted = JSON.stringify(withRepeatedCallNotes([...call(1), ...call(2), ...call(3)]));
    expect(noted).toContain('Use the result you already have, or try something different.');
    expect(noted).not.toContain('Looking again');
  });
});
