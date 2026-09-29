import { describe, expect, it, vi } from 'vitest';

import {
  createProgressCheck,
  PROGRESS_MAX_REPEAT_ASKS,
  type ProgressJudge,
  type ProgressSummary,
  type ProgressVerdict,
} from '../progress-judge.js';
import type { ModelStepResult, StepSnapshot } from '../types.js';

const SECRET = 'sk-live-SEEDED-0123456789abcdef';
const FILE_BODY = 'table 1, Priya Shah, 7pm, window seat';
const ABSOLUTE_PATH = '/Users/priya/Documents/cafe/bookings.csv';

function snapshot(index: number, toolName: string, input: unknown, output: unknown): StepSnapshot {
  const toolCallId = `call-${String(index)}`;
  return {
    text: '',
    toolCalls: [{ toolCallId, toolName, input }],
    toolResults: [{ type: 'tool-result', toolCallId, toolName, output }],
  };
}

function modelStep(step: StepSnapshot, approvalReplay = false): ModelStepResult {
  return {
    uiMessages: [],
    responseMessages: [],
    step,
    finishReason: 'tool-calls',
    ...(approvalReplay ? { approvalReplay } : {}),
  };
}

/** A judge that records what it was shown and answers `verdict`. */
function recordingJudge(verdict: ProgressVerdict | (() => Promise<ProgressVerdict>)) {
  const seen: ProgressSummary[] = [];
  const judge: ProgressJudge = {
    judge: async (summary) => {
      seen.push(summary);
      return typeof verdict === 'function' ? verdict() : verdict;
    },
  };
  return { judge, seen };
}

/** Feed `count` steps through the check, one at a time; returns each step's answer. */
async function drive(
  judge: ProgressJudge,
  count: number,
  make: (index: number) => StepSnapshot,
  stepLimit = 100
) {
  const check = createProgressCheck({ judge, stepLimit, now: () => 0 });
  const steps: StepSnapshot[] = [];
  const answers = [];
  for (let index = 1; index <= count; index += 1) {
    const step = make(index);
    steps.push(step);
    answers.push(await check?.check(modelStep(step), steps));
  }
  return answers;
}

const sameCall = (index: number) =>
  snapshot(index, 'fs.read', { path: ABSOLUTE_PATH }, `${FILE_BODY} ${SECRET}`);

describe('JEV-DECIDE-1 progress check', () => {
  it('does nothing without a judge', () => {
    expect(createProgressCheck({ stepLimit: 10, now: () => 0 })).toBeUndefined();
  });

  it('asks on the third identical call and shows only names, comparisons and counts', async () => {
    const { judge, seen } = recordingJudge('unsure');
    const answers = await drive(judge, 3, sameCall);

    expect(answers).toEqual([null, null, null]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      trigger: 'repeated_call',
      step: 3,
      stepLimit: 100,
      elapsedSeconds: 0,
      recentCalls: [
        { tool: 'fs.read', sameInput: false, sameResult: false, failed: false },
        { tool: 'fs.read', sameInput: true, sameResult: true, failed: false },
        { tool: 'fs.read', sameInput: true, sameResult: true, failed: false },
      ],
      distinctInputs: 1,
      distinctResults: 1,
      longestIdenticalRun: 3,
    });
  });

  it('never carries a secret, a file body or an absolute path, and stays under 1 KB', async () => {
    const { judge, seen } = recordingJudge('unsure');
    const hostileName = `${ABSOLUTE_PATH} ${SECRET} ${'x'.repeat(200)}`;
    await drive(judge, 12, (index) =>
      index % 2 === 0 ? sameCall(index) : snapshot(index, hostileName, { SECRET }, FILE_BODY)
    );
    await drive(judge, 1, sameCall, 1);

    expect(seen.length).toBeGreaterThan(1);
    for (const summary of seen) {
      const text = JSON.stringify(summary);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(FILE_BODY);
      expect(text).not.toContain(ABSOLUTE_PATH);
      expect(text).not.toContain('/Users');
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(1024);
    }
  });

  it('asks again only after a gap, at most three times, and once more at the step limit', async () => {
    const { judge, seen } = recordingJudge('progressing');
    const answers = await drive(judge, 30, sameCall, 30);

    expect(answers.every((answer) => answer === null)).toBe(true);
    expect(seen.map(({ trigger, step }) => `${trigger}@${String(step)}`)).toEqual([
      'repeated_call@3',
      'repeated_call@8',
      'repeated_call@13',
      'step_limit@30',
    ]);
    expect(seen.filter(({ trigger }) => trigger === 'repeated_call')).toHaveLength(
      PROGRESS_MAX_REPEAT_ASKS
    );
  });

  it('does not ask while each call gets a new answer', async () => {
    const { judge, seen } = recordingJudge('stuck');
    await drive(judge, 10, (index) =>
      snapshot(index, 'fs.read', { path: 'a' }, `v${String(index)}`)
    );
    expect(seen).toEqual([]);
  });

  it('stops only on a stuck verdict, and treats a throw as unsure', async () => {
    expect((await drive(recordingJudge('stuck').judge, 3, sameCall)).at(-1)).toBe('repeated_call');
    expect((await drive(recordingJudge('unsure').judge, 3, sameCall)).at(-1)).toBeNull();
    const throwing = recordingJudge(async () => {
      throw new Error('jev down');
    });
    expect((await drive(throwing.judge, 3, sameCall)).at(-1)).toBeNull();
    expect(throwing.seen).toHaveLength(1);
  });

  it('asks at the step limit even when the calls are moving', async () => {
    const { judge, seen } = recordingJudge('stuck');
    const answers = await drive(
      judge,
      4,
      (index) => snapshot(index, 'fs.read', { n: index }, index),
      4
    );
    expect(answers).toEqual([null, null, null, 'step_limit']);
    expect(seen.map(({ trigger }) => trigger)).toEqual(['step_limit']);
  });

  it('skips an approval replay, which is not new work', async () => {
    const judge = { judge: vi.fn(async (): Promise<ProgressVerdict> => 'stuck') };
    const check = createProgressCheck({ judge, stepLimit: 1, now: () => 0 });
    const step = sameCall(1);
    expect(await check?.check(modelStep(step, true), [step])).toBeNull();
    expect(judge.judge).not.toHaveBeenCalled();
  });
});
