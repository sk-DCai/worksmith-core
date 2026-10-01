import { describe, expect, it } from 'vitest';
import { AGENT_ACTIVITY_LIMITS, agentActivityEntrySchema, channelMap } from '../src/index.js';

/**
 * FOOTPRINT-HOVER-1: a Log entry may carry the display form of its whole
 * target (`~/Documents/leads.csv`), so the row's hover never needs the raw path
 * with the username in it.
 */

const footprint = {
  id: 'footprint:fp-1',
  kind: 'footprint' as const,
  verb: 'created',
  target: '/Users/priya/Documents/leads.csv',
  detail: null,
  status: null,
  reason: null,
  taskId: 'task-1',
  runId: 'run-1',
  occurredAt: '2026-10-01T09:00:00.000Z',
};

describe('an activity entry’s target display form', () => {
  it('stays optional, so an entry whose target is already its own display form carries none', () => {
    expect(agentActivityEntrySchema.parse(footprint).targetDisplay).toBeUndefined();
  });

  it('carries the display form through the activity channel', () => {
    const entry = { ...footprint, targetDisplay: '~/Documents/leads.csv' };
    expect(agentActivityEntrySchema.parse(entry).targetDisplay).toBe('~/Documents/leads.csv');
    const response = channelMap.agents.listActivity.response.parse({
      ok: true,
      value: { agentId: 'agent-1', entries: [entry] },
    });
    if (!response.ok) throw new Error('Expected an activity page');
    expect(response.value.entries[0]?.targetDisplay).toBe('~/Documents/leads.csv');
  });

  it('is never empty and never longer than a target', () => {
    expect(agentActivityEntrySchema.safeParse({ ...footprint, targetDisplay: '' }).success).toBe(
      false
    );
    expect(
      agentActivityEntrySchema.safeParse({
        ...footprint,
        targetDisplay: 'a'.repeat(AGENT_ACTIVITY_LIMITS.targetCharacters + 1),
      }).success
    ).toBe(false);
  });
});

/** FOOTPRINT-HOVER-2 v1.2: the read model's label for a footprint rides beside its display form. */
describe('an activity entry’s label', () => {
  it('carries through the schema, and is never empty', () => {
    const entry = { ...footprint, targetDisplay: '~', labelDisplay: '~', target: '/Users/priya' };
    expect(agentActivityEntrySchema.parse(entry).labelDisplay).toBe('~');
    expect(agentActivityEntrySchema.safeParse({ ...entry, labelDisplay: '' }).success).toBe(false);
  });
});
