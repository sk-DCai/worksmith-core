// #460 compaction probe (R6's candidate). Claude Opus 5.5 binds each replayed
// thinking block to the exact history before it ("preserved thinking"): a block
// may be replayed only under the prefix it was produced with, or not at all.
//
// This pins what the production turn compaction does today. It keeps the recent
// tail VERBATIM (keep-tail compaction), signed reasoning included, behind a new
// summary, so a retained block is replayed under a prefix it never saw: a 400 on
// an account enforced on the check, a cache miss on any other. `it.fails` marks
// the known gap: the property below is the one a fix must make true, and this
// test starts failing (turns green) the day it holds.

import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { assembleStepContext } from '../context-compaction.js';
import type { HistorySummarizerPort } from '../history-summarizer.js';
import { createTurnCompactionHooks } from '../turn-compaction.js';

const SIGNATURE = 'sig-step-7';

const summarizer: HistorySummarizerPort = { summarize: async () => 'SUMMARY' };

function transcript(): readonly ModelMessage[] {
  const older = Array.from({ length: 400 }, (_unused, index) =>
    index % 2 === 0
      ? ({ role: 'user', content: `question ${index} ${'q'.repeat(300)}` } satisfies ModelMessage)
      : ({
          role: 'assistant',
          content: `answer ${index} ${'a'.repeat(300)}`,
        } satisfies ModelMessage)
  );
  return [
    ...older,
    { role: 'user', content: 'Build the booking page.' },
    {
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: '',
          providerOptions: { amazonBedrock: { signature: SIGNATURE } },
        },
        { type: 'tool-call', toolCallId: 'call-7', toolName: 'fs.list', input: { path: '.' } },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-7',
          toolName: 'fs.list',
          output: { type: 'text', value: 'index.html' },
        },
      ],
    },
  ] as ModelMessage[];
}

const signedAt = (messages: readonly ModelMessage[]): number =>
  messages.findIndex((message) => JSON.stringify(message).includes(SIGNATURE));

describe('turn compaction and replayed thinking (#460 probe)', () => {
  it.fails('never replays a signed thinking block under a prefix it was not produced with', async () => {
    const messages = transcript();
    const compaction = createTurnCompactionHooks({
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      instructions: 'SYSTEM PROMPT',
      tools: {},
      modelId: 'global.anthropic.claude-opus-5-5',
      runId: 'run-1',
      summaryKey: { agentId: 'agent-1', source: 'source-a', model: 'opus' },
      summarizer,
      epoch: { epoch: 'sha256:epoch-a', epochAlgo: 1 },
      options: { contextLimitTokens: 20_000, retainTokens: 400 },
    });

    const assembled = await assembleStepContext({ hooks: compaction.hooks, messages });
    expect(assembled.historyOffloaded).toBe(true);

    const before = signedAt(messages);
    const after = signedAt(assembled.messages);
    // Either the block is gone, or everything before it is byte-identical.
    if (after >= 0) {
      expect(JSON.stringify(assembled.messages.slice(0, after))).toBe(
        JSON.stringify(messages.slice(0, before))
      );
    }
  });
});
