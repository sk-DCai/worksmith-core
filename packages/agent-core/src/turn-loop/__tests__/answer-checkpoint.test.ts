import { ASK_USER_TOOL_NAME } from '@worksmith/protocol';
import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { answeredQuestionResult, seedAnsweredQuestionCheckpoint } from '../answer-checkpoint.js';
import { applyCrashRepairToCheckpoint } from '../crash-repair.js';
import type { TurnCheckpoint } from '../types.js';

const question: ModelMessage[] = [
  { role: 'user', content: 'tidy the report' },
  {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'ask-1',
        toolName: ASK_USER_TOOL_NAME,
        input: { question: 'Which month?' },
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'ask-1',
        toolName: ASK_USER_TOOL_NAME,
        output: { type: 'text', value: 'The question was put in front of the user.' },
      },
    ],
  },
];

const FINAL: TurnCheckpoint = {
  runId: 'run-asked',
  inputMessageId: 'msg-1',
  revision: 4,
  generation: 2,
  stepIndex: 3,
  inputHash: 'sha256:final',
  provider: {
    providerId: 'bedrock',
    modelId: 'model-x',
    keyReference: 'kr-1',
    options: {},
    runId: 'run-asked',
    agentId: 'agent-1',
  },
  instructions: 'be useful',
  runtimeContext: { agentId: 'agent-1', userId: 'user-1', conversationId: 'conv-1' },
  toolDefinitionHash: 'sha256:tools',
  maxOutputTokens: 1024,
  maxSteps: 32,
  messages: question,
  activeTools: [ASK_USER_TOOL_NAME],
  steps: [],
  uiMessages: [],
  terminalFinishReason: 'stop',
};

describe('the checkpoint an answered task question continues from (L1-8b, CL-398 B)', () => {
  it('replaces the question’s result with the answer, as revision 0 of the new run', async () => {
    const seeded = await seedAnsweredQuestionCheckpoint(FINAL, {
      runId: 'run-answer',
      inputMessageId: 'msg-answer',
      answer: 'March',
    });
    expect(seeded).toMatchObject({
      runId: 'run-answer',
      inputMessageId: 'msg-answer',
      revision: 0,
      generation: 0,
      stepIndex: 0,
      provider: { runId: 'run-answer', agentId: 'agent-1', keyReference: 'kr-1' },
    });
    expect(seeded?.terminalFinishReason).toBeUndefined();
    expect(seeded?.messages.slice(0, 2)).toEqual(question.slice(0, 2));
    expect(seeded?.messages[2]).toEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'ask-1',
          toolName: ASK_USER_TOOL_NAME,
          output: { type: 'text', value: answeredQuestionResult('March') },
        },
      ],
    });
    // Append-only: the asking run's checkpoint is left as it was.
    expect(FINAL.messages[2]).toBe(question[2]);
  });

  it('hashes its own input the way the checkpoint identity does', async () => {
    const seeded = await seedAnsweredQuestionCheckpoint(FINAL, {
      runId: 'run-answer',
      inputMessageId: 'msg-answer',
      answer: 'March',
    });
    if (seeded === undefined) throw new Error('no seed');
    expect(seeded.inputHash).not.toBe(FINAL.inputHash);
    // The crash-repair recompute is pinned to `turn-checkpoint.ts`; appending
    // nothing through it over the seeded fields must give the same hash.
    const pinned = await applyCrashRepairToCheckpoint(
      { ...seeded, messages: seeded.messages.slice(0, -1) },
      { repairs: [], messages: seeded.messages.slice(-1) }
    );
    expect(pinned.inputHash).toBe(seeded.inputHash);
  });

  it('has nothing to continue from when the run never asked', async () => {
    expect(
      await seedAnsweredQuestionCheckpoint(
        { ...FINAL, messages: question.slice(0, 1) },
        { runId: 'run-answer', inputMessageId: 'msg-answer', answer: 'March' }
      )
    ).toBeUndefined();
  });
});
