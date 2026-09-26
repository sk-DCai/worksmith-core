import { describe, expect, it } from 'vitest';
import { agentActivityEntrySchema, channelMap } from '../src/index.js';

const hash = (character: string): string => `sha256:${character.repeat(64)}`;
const run = {
  id: 'run:run-1',
  kind: 'run' as const,
  verb: 'ran',
  target: 'Plan the launch',
  detail: '1 step',
  status: 'ok' as const,
  reason: null,
  taskId: 'task-1',
  runId: 'run-1',
  occurredAt: '2026-09-26T09:00:00.000Z',
};

describe('activity skill fragments', () => {
  it('keeps legacy entries valid without inferring skill use', () => {
    const parsed = agentActivityEntrySchema.parse(run);
    expect(parsed.skillFragments).toBeUndefined();
    expect(parsed.skillFragmentsOmittedCount).toBeUndefined();
  });

  it('carries only persisted name/hash records and an omitted count through the activity channel', () => {
    const entry = {
      ...run,
      skillFragments: [
        { name: 'volatile:skill-refused:worksmith:missing', hash: hash('a') },
        { name: 'volatile:skill:worksmith:planning', hash: hash('b') },
      ],
      skillFragmentsOmittedCount: 3,
    };
    const parsed = agentActivityEntrySchema.parse(entry);
    expect(parsed.skillFragments).toEqual(entry.skillFragments);
    expect(parsed.skillFragmentsOmittedCount).toBe(3);
    const response = channelMap.agents.listActivity.response.parse({
      ok: true,
      value: { agentId: 'agent-1', entries: [entry] },
    });
    if (!response.ok) throw new Error('Expected an activity page');
    expect(response.value.entries[0]).toMatchObject(entry);
  });

  it('bounds records and rejects invented metadata or invalid omission counts', () => {
    const fragment = { name: 'volatile:skill:worksmith:planning', hash: hash('c') };
    expect(
      agentActivityEntrySchema.safeParse({
        ...run,
        skillFragments: Array.from({ length: 17 }, () => fragment),
        skillFragmentsOmittedCount: 0,
      }).success
    ).toBe(false);
    expect(
      agentActivityEntrySchema.safeParse({
        ...run,
        skillFragments: [{ ...fragment, source: 'catalogue' }],
        skillFragmentsOmittedCount: 0,
      }).success
    ).toBe(false);
    expect(
      agentActivityEntrySchema.safeParse({
        ...run,
        skillFragments: [fragment],
        skillFragmentsOmittedCount: -1,
      }).success
    ).toBe(false);
  });
});
