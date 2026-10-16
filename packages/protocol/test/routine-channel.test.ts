import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/index.js';

describe('routine Undo contract', () => {
  it('requires a token and rejects unrelated fields on Restore', () => {
    const request = channelMap.automation.routine.request;
    expect(
      request.safeParse({ id: 'routine', action: 'restore', restoreToken: 'delete-cycle' }).success
    ).toBe(true);
    expect(request.safeParse({ id: 'routine', action: 'restore' }).success).toBe(false);
    expect(
      request.safeParse({ id: 'routine', action: 'restore', restoreToken: '', enabled: true })
        .success
    ).toBe(false);
  });
  it('adds optional expiring Undo metadata while preserving event deletion responses', () => {
    const response = channelMap.automation.delete.response;
    expect(
      response.safeParse({
        ok: true,
        value: { deletedScheduleId: null, deletedTriggerId: 'event' },
      }).success
    ).toBe(true);
    expect(
      response.safeParse({
        ok: true,
        value: {
          deletedScheduleId: 'routine',
          deletedTriggerId: 'trigger',
          restore: { restoreToken: 'delete-cycle', restoreUntil: '2026-10-16T12:01:00.000Z' },
        },
      }).success
    ).toBe(true);
    expect(
      response.safeParse({
        ok: true,
        value: {
          deletedScheduleId: 'routine',
          deletedTriggerId: 'trigger',
          restore: { restoreToken: 'delete-cycle', restoreUntil: 'later' },
        },
      }).success
    ).toBe(false);
  });
});
