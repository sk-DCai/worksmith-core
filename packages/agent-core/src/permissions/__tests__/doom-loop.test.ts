import { describe, expect, it } from 'vitest';

import { CompletedWriteLoopTracker, loopClassOf } from '../doom-loop.js';

describe('completed write repetition (CL191)', () => {
  const next = { toolName: 'fs.write', inputHash: 'input-a', classification: 'write' as const };
  const success = { kind: 'success' as const, resultHash: 'result-a' };
  const failure = { kind: 'failure' as const, errorCode: 'out_of_grant' };

  it.each([
    success,
    failure,
  ])('gates only after three completed matching outcomes: %j', (outcome) => {
    const tracker = new CompletedWriteLoopTracker();
    for (let index = 0; index < 3; index++) {
      expect(tracker.shouldGate(next)).toBe(false);
      tracker.record({ ...next, toolCallId: `call-${index}`, outcome });
    }
    expect(tracker.shouldGate(next)).toBe(true);
    expect(tracker.shouldGate({ ...next, inputHash: 'input-b' })).toBe(false);
    expect(tracker.shouldGate({ ...next, toolName: 'fs.edit' })).toBe(false);
  });

  it.each([
    { kind: 'success' as const, resultHash: 'result-b' },
    { kind: 'failure' as const, errorCode: 'conflict' },
  ])('a different result breaks a repeated failure streak: %j', (different) => {
    const tracker = new CompletedWriteLoopTracker();
    tracker.record({ ...next, toolCallId: '1', outcome: failure });
    tracker.record({ ...next, toolCallId: '2', outcome: failure });
    tracker.record({ ...next, toolCallId: '3', outcome: different });
    expect(tracker.shouldGate(next)).toBe(false);
  });

  it('ignores reads and never asks for a read even after a repeated write', () => {
    const tracker = new CompletedWriteLoopTracker();
    const read = { ...next, toolName: 'fs.search', classification: 'read' as const };
    for (let index = 0; index < 3; index++)
      tracker.record({ ...read, toolCallId: `read-${index}`, outcome: success });
    expect(tracker.shouldGate(read)).toBe(false);
    expect(tracker.shouldGate(next)).toBe(false);
    for (let index = 0; index < 3; index++)
      tracker.record({ ...next, toolCallId: `write-${index}`, outcome: success });
    expect(tracker.shouldGate(read)).toBe(false);
    expect(tracker.shouldGate(next)).toBe(true);
  });

  it('classes a call by its permission key: reads are the known read keys, all else writes', () => {
    expect(['fs.read', 'schedule.list', 'web.fetch'].map(loopClassOf)).toEqual([
      'read',
      'read',
      'read',
    ]);
    expect(['fs.write', 'capability.execute', 'a2a.message', 'new.key'].map(loopClassOf)).toEqual([
      'write',
      'write',
      'write',
      'write',
    ]);
  });

  it('counts a duplicated lifecycle completion once and keeps runs isolated', () => {
    const tracker = new CompletedWriteLoopTracker();
    for (let index = 0; index < 3; index++)
      tracker.record({ ...next, toolCallId: 'same-call', outcome: success });
    expect(tracker.shouldGate(next)).toBe(false);
    tracker.record({ ...next, toolCallId: 'second-call', outcome: success });
    tracker.record({ ...next, toolCallId: 'third-call', outcome: success });
    expect(tracker.shouldGate(next)).toBe(true);
    expect(new CompletedWriteLoopTracker().shouldGate(next)).toBe(false);
  });
});
