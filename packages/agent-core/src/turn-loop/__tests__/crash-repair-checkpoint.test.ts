import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  applyCrashRepairToCheckpoint,
  repairInterruptedToolCalls,
  TOOL_OUTCOME_UNKNOWN_GUIDANCE,
} from '../crash-repair.js';
import { advanceCheckpointForApproval } from '../turn-checkpoint.js';
import type { TurnCheckpoint } from '../types.js';

const CHECKPOINT: TurnCheckpoint = {
  runId: 'run-1',
  inputMessageId: 'msg-1',
  revision: 3,
  generation: 1,
  stepIndex: 2,
  inputHash: 'sha256:stale',
  provider: {
    providerId: 'anthropic',
    modelId: 'claude-x',
    keyReference: 'kr-1',
    options: { maxOutputTokens: 1024 },
  },
  instructions: 'be useful',
  runtimeContext: { agentId: 'agent-1', userId: 'user-1', conversationId: 'conv-1' },
  toolDefinitionHash: 'sha256:tools',
  maxOutputTokens: 1024,
  maxSteps: 8,
  messages: [{ role: 'user', content: 'write the file' }],
  activeTools: ['write_file'],
  steps: [],
  uiMessages: [],
};

describe('applyCrashRepairToCheckpoint', () => {
  it('returns the checkpoint untouched when there is nothing to repair', async () => {
    const repaired = await applyCrashRepairToCheckpoint(CHECKPOINT, { repairs: [], messages: [] });
    expect(repaired).toBe(CHECKPOINT);
  });

  it('appends the repair pair, advances the revision, and keeps step and generation', async () => {
    const repair = repairInterruptedToolCalls([
      {
        toolCallId: 'call-1',
        toolName: 'write_file',
        input: { path: '/tmp/a.txt' },
        callStarted: true,
        outcomeRecorded: false,
      },
    ]);
    const repaired = await applyCrashRepairToCheckpoint(CHECKPOINT, repair);
    expect(repaired.revision).toBe(CHECKPOINT.revision + 1);
    expect(repaired.generation).toBe(CHECKPOINT.generation);
    expect(repaired.stepIndex).toBe(CHECKPOINT.stepIndex);
    expect(repaired.messages).toHaveLength(3);
    expect(JSON.stringify(repaired.messages)).toContain(TOOL_OUTCOME_UNKNOWN_GUIDANCE);
    expect(repaired.inputHash).not.toBe(CHECKPOINT.inputHash);
  });

  /**
   * THE PIN. `applyCrashRepairToCheckpoint` recomputes `inputHash` over the same
   * field list as `turn-checkpoint.ts`'s private `checkpointInputHash`, which it
   * cannot import. Appending ONE message through each path must produce the same
   * hash — so a change to what the checkpoint identity covers fails here rather
   * than forking two identities that only disagree after a crash.
   */
  it('hashes exactly what the checkpoint identity hashes', async () => {
    const message: ModelMessage = { role: 'assistant', content: 'ok' };
    const throughApproval = await advanceCheckpointForApproval(CHECKPOINT, message);
    const throughRepair = await applyCrashRepairToCheckpoint(CHECKPOINT, {
      repairs: [],
      messages: [message],
    });
    expect(throughRepair.inputHash).toBe(throughApproval.inputHash);
    expect(throughRepair.revision).toBe(throughApproval.revision);
  });
});
