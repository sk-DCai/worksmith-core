import { describe, expect, it, vi } from 'vitest';
import { CandidateLifecycle, detectTaskBoundary, promotionSignalQualifies } from './index.js';

describe('task promotion policy', () => {
  it('defaults uncertain conversational boundaries to the same task', () => {
    expect(
      detectTaskBoundary({
        promptText: 'What about the numbers from last month?',
        hasOpenTask: true,
      }).action
    ).toBe('same_task');
    expect(
      detectTaskBoundary({ promptText: 'new task: draft a note', hasOpenTask: true }).action
    ).toBe('new_task');
  });

  it('qualifies material work only — a request and a trigger are not work', () => {
    for (const reason of ['subtask', 'approval_gate', 'artifact_produced'] as const) {
      expect(promotionSignalQualifies({ reason })).toBe(true);
    }
    // CONTRACTS §4: the two STARTING signals say a run began, not that anything
    // came of it. Promoting on them is what made every chat reply a task.
    for (const reason of ['user_explicit', 'external_trigger'] as const) {
      expect(promotionSignalQualifies({ reason })).toBe(false);
    }
    for (const accessMode of ['read', 'write'] as const) {
      expect(
        promotionSignalQualifies({ reason: 'tool_finished', toolClass: 'external', accessMode })
      ).toBe(true);
    }
    expect(
      promotionSignalQualifies({
        reason: 'tool_finished',
        toolClass: 'workspace',
        accessMode: 'write',
      })
    ).toBe(true);
    // Reading ten files to answer a question is research, and research is a reply.
    expect(
      promotionSignalQualifies({
        reason: 'tool_finished',
        toolClass: 'workspace',
        accessMode: 'read',
      })
    ).toBe(false);
    expect(
      promotionSignalQualifies({
        reason: 'tool_finished',
        toolClass: 'local_compute',
        accessMode: 'write',
      })
    ).toBe(false);
  });

  it('promotes once, appends later reasons, and discards an unqualified candidate', () => {
    const onPromote = vi.fn();
    const onDiscard = vi.fn();
    const lifecycle = new CandidateLifecycle({ onPromote, onDiscard, now: () => 10 });
    lifecycle.start({ candidateId: 'candidate-1', taskId: 'task-1', title: 'Do work' });
    expect(
      lifecycle.observe({
        reason: 'tool_finished',
        toolClass: 'local_compute',
        accessMode: 'read',
      }).kind
    ).toBe('ignored');
    // The ask itself changes nothing; the first WRITE is what mints the task.
    expect(lifecycle.observe({ reason: 'user_explicit' }).kind).toBe('ignored');
    expect(
      lifecycle.observe({
        reason: 'tool_finished',
        toolClass: 'workspace',
        accessMode: 'write',
      }).kind
    ).toBe('promoted');
    expect(lifecycle.observe({ reason: 'artifact_produced' }).kind).toBe('reason_appended');
    expect(onPromote).toHaveBeenCalledTimes(1);
    expect(lifecycle.current()?.reasons).toEqual(['tool_finished', 'artifact_produced']);
    lifecycle.close();
    lifecycle.start({ candidateId: 'candidate-2', taskId: 'task-2', title: 'Think' });
    lifecycle.observe({
      reason: 'tool_finished',
      toolClass: 'local_compute',
      accessMode: 'read',
    });
    expect(lifecycle.close()?.kind).toBe('discarded');
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});
