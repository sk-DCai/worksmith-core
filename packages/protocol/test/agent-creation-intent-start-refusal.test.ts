import { describe, expect, it } from 'vitest';
import { agentCreationIntentSchema, createPublicError } from '../src/index.js';

/** A goal whose agent exists and whose first start is still owed. */
const created = {
  schemaVersion: 1,
  intentId: 'intent',
  profileId: 'profile',
  accountId: null,
  firstRunId: 'first-run',
  chatScopeId: 'assistant',
  goalMessageId: 'goal-message',
  goal: 'Plan my balcony garden',
  model: {
    kind: 'personal',
    pin: { sourceId: 'bedrock-source', modelId: 'us.openai.gpt-5.6-sol', effort: null },
  },
  configuration: { name: 'Planner', description: 'Plans', persona: 'Plan', requirements: [] },
  work: { agentId: 'goal-agent', taskId: 'goal-task' },
  admission: {
    request: {
      clientRequestId: 'first-run',
      taskId: 'goal-task',
      agentId: 'goal-agent',
      projectId: null,
      inputMessageId: 'goal-message',
      content: 'Plan my balcony garden',
      provider: { providerId: 'bedrock', modelId: 'us.openai.gpt-5.6-sol', options: {} },
      acknowledgeSensitiveContent: false,
    },
    receipt: null,
  },
  checkpoint: 'agent_created',
  interruption: null,
  createdAt: '2026-09-22T00:00:00.000Z',
  updatedAt: '2026-09-22T00:00:00.000Z',
};

describe('a refused first start on the persisted intent (D-4 / D-R24)', () => {
  it('a run_failed record without startRefusal still parses (the field is optional)', () => {
    expect(() =>
      agentCreationIntentSchema.parse({ ...created, interruption: 'run_failed' })
    ).not.toThrow();
  });
  it('startRefusal with any interruption other than run_failed is rejected', () => {
    for (const interruption of [null, 'creation_failed', 'cancelled', 'network_unavailable']) {
      expect(() =>
        agentCreationIntentSchema.parse({
          ...created,
          interruption,
          startRefusal: createPublicError('conflict'),
        })
      ).toThrow(/run_failed/u);
    }
  });
  it('startRefusal cannot survive a started run: the utility strips it, and the schema refuses it anyway', () => {
    expect(() =>
      agentCreationIntentSchema.parse({
        ...created,
        checkpoint: 'run_started',
        admission: { ...created.admission, receipt: { runtimeRunId: 'r', productRunId: 'p' } },
        startRefusal: createPublicError('conflict'),
      })
    ).toThrow(/run_failed/u);
  });
  it('round-trips through JSON as the utility stores it', () => {
    const failed = agentCreationIntentSchema.parse({
      ...created,
      interruption: 'run_failed',
      startRefusal: createPublicError('workspace_suspended'),
    });
    expect(agentCreationIntentSchema.parse(JSON.parse(JSON.stringify(failed)))).toEqual(failed);
  });
});
