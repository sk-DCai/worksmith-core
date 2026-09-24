import { describe, expect, it } from 'vitest';
import {
  TASK_STEP_LIMITS,
  type TaskStep,
  taskStepListRequestSchema,
  taskStepPageSchema,
  taskStepSchema,
} from '../src/entities/task-step.js';

const at = (second: number) => `2026-09-24T10:00:${String(second).padStart(2, '0')}.000Z`;

const examples = {
  attempt: {
    id: 'attempt:1',
    kind: 'attempt',
    at: at(0),
    attempt: 1,
    reason: 'started',
    fromCheckpointKey: null,
    runId: 'run-1',
  },
  model: {
    id: 'model-step:a1',
    kind: 'model-step',
    at: at(1),
    attempt: 1,
    stepNumber: 1,
    summary: 'Read the four invoices',
  },
  tool: {
    id: 'tool-call:r1',
    kind: 'tool-call',
    at: at(2),
    attempt: 1,
    toolName: 'files.write',
    outcome: 'ok',
    summary: 'Wrote ledger.xlsx',
    modelStepId: 'model-step:a1',
    receiptId: 'receipt-1',
    output: { artifactId: 'artifact-1', name: 'ledger.xlsx', mimeType: null },
  },
  checkpoint: {
    id: 'checkpoint:c1',
    kind: 'checkpoint',
    at: at(3),
    attempt: 1,
    checkpointKey: 'cp-1',
    taskStateVersion: 1,
    outputs: [{ artifactId: 'artifact-1', name: 'ledger.xlsx', mimeType: null }],
  },
  state: {
    id: 'task-state:v1',
    kind: 'task-state',
    at: at(4),
    attempt: 1,
    version: 1,
    state: {
      goal: 'Put the August invoices in a ledger',
      decisions: ['One row per invoice'],
      openItems: ['Scanned invoice 3 is hard to read'],
      nextStep: 'Add supplier totals',
    },
  },
} as const;

describe('TaskStep', () => {
  it('parses every kind, with a stable id, a time and an attempt number', () => {
    for (const example of Object.values(examples)) {
      const parsed = taskStepSchema.parse(example);
      expect(parsed).toMatchObject({ id: example.id, at: example.at, attempt: 1 });
    }
  });

  it('reports per-step tokens and cost as "not-reported" until L2-2 fills them, never as zero', () => {
    const parsed = taskStepSchema.parse(examples.model);
    expect(parsed).toMatchObject({ tokens: 'not-reported', costMicrocents: 'not-reported' });
    const reported = taskStepSchema.parse({
      ...examples.model,
      tokens: { uncached: 10, cacheRead: 90, cacheWrite: 0, output: 5, reasoning: 0 },
      costMicrocents: 1_200,
    });
    expect(reported).toMatchObject({ costMicrocents: 1_200 });
  });

  it('keeps the vocabularies closed', () => {
    for (const outcome of ['ok', 'failed', 'denied', 'uncertain']) {
      expect(taskStepSchema.safeParse({ ...examples.tool, outcome }).success).toBe(true);
    }
    expect(taskStepSchema.safeParse({ ...examples.tool, outcome: 'maybe' }).success).toBe(false);
    for (const reason of ['started', 'resumed-after-restart', 'recovery']) {
      expect(taskStepSchema.safeParse({ ...examples.attempt, reason }).success).toBe(true);
    }
    expect(taskStepSchema.safeParse({ ...examples.attempt, reason: 'retry' }).success).toBe(false);
    expect(taskStepSchema.safeParse({ ...examples.attempt, kind: 'compaction' }).success).toBe(
      false
    );
    expect(taskStepSchema.safeParse({ ...examples.tool, extra: true }).success).toBe(false);
  });

  it('names the run of each attempt, or null before one is admitted', () => {
    expect(taskStepSchema.safeParse({ ...examples.attempt, runId: null }).success).toBe(true);
    const { runId: _runId, ...withoutRun } = examples.attempt;
    expect(taskStepSchema.safeParse(withoutRun).success).toBe(false);
    expect(taskStepSchema.safeParse({ ...examples.attempt, runId: '' }).success).toBe(false);
    expect(
      taskStepSchema.safeParse({
        ...examples.attempt,
        runId: 'r'.repeat(TASK_STEP_LIMITS.idCharacters + 1),
      }).success
    ).toBe(false);
  });

  it('bounds attempts, strings and arrays', () => {
    expect(taskStepSchema.safeParse({ ...examples.attempt, attempt: 0 }).success).toBe(false);
    const long = 'x'.repeat(TASK_STEP_LIMITS.summaryCharacters + 1);
    expect(taskStepSchema.safeParse({ ...examples.model, summary: long }).success).toBe(false);
    const outputs = Array.from({ length: TASK_STEP_LIMITS.checkpointOutputs + 1 }, (_, i) => ({
      artifactId: `artifact-${i}`,
      name: `file-${i}.xlsx`,
      mimeType: null,
    }));
    expect(taskStepSchema.safeParse({ ...examples.checkpoint, outputs }).success).toBe(false);
  });
});

describe('TaskStep page', () => {
  const items: TaskStep[] = Object.values(examples).map((example) => taskStepSchema.parse(example));

  it('is oldest first by time, not by string order', () => {
    expect(taskStepPageSchema.safeParse({ items, nextCursor: null }).success).toBe(true);
    expect(
      taskStepPageSchema.safeParse({ items: [...items].reverse(), nextCursor: 'c' }).success
    ).toBe(false);
    const mixedPrecision = [
      { ...examples.attempt, at: '2026-09-24T10:00:00Z' },
      { ...examples.model, at: '2026-09-24T10:00:00.500Z' },
    ];
    expect(taskStepPageSchema.safeParse({ items: mixedPrecision, nextCursor: null }).success).toBe(
      true
    );
  });

  it('stays within the item bound and the public response cap', () => {
    const tooMany = Array.from({ length: TASK_STEP_LIMITS.pageItems + 1 }, () => examples.attempt);
    expect(taskStepPageSchema.safeParse({ items: tooMany, nextCursor: null }).success).toBe(false);
    const heavy = Array.from({ length: TASK_STEP_LIMITS.pageItems }, (_, i) => ({
      ...examples.state,
      id: `task-state:v${i + 1}`,
      version: i + 1,
      state: { ...examples.state.state, goal: 'g'.repeat(TASK_STEP_LIMITS.goalCharacters) },
    }));
    const result = taskStepPageSchema.safeParse({ items: heavy, nextCursor: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('byte limit');
  });

  it('takes a task id, an optional cursor and a bounded limit', () => {
    expect(taskStepListRequestSchema.parse({ taskId: 'task-1' })).toEqual({
      taskId: 'task-1',
      limit: 100,
    });
    expect(taskStepListRequestSchema.safeParse({ taskId: 'task-1', limit: 201 }).success).toBe(
      false
    );
    expect(taskStepListRequestSchema.safeParse({ taskId: 'task-1', cursor: '' }).success).toBe(
      false
    );
  });
});
