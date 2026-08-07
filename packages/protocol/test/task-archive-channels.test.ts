import { describe, expect, it } from 'vitest';
import { archivedTaskSchema, channelMap, setTaskArchivedRequestSchema } from '../src/index.js';

/**
 * E2E fleet 2026-08-07, F-17: "Archive task" was offered from four places and
 * had no channel behind any of them. These pin the contract that now does.
 *
 * `title` travels WITH the archive intent because the archive row snapshots it
 * — the Archived page must be able to name a row whose source is a shipped
 * fixture rather than a durable task (F-28/F-29), and a page that prints a raw
 * id instead of a name is the bug this avoided.
 */

const row = {
  taskId: 'task-1',
  title: 'Rewrite the changelog',
  archivedAt: '2026-08-07T09:00:00.000Z',
} as const;

describe('the task-archive channels', () => {
  it('carries the id, the display title and the direction, and nothing else', () => {
    expect(
      channelMap.tasks.setArchived.request.parse({
        taskId: 'task-1',
        title: 'Rewrite the changelog',
        archived: true,
      })
    ).toEqual({ taskId: 'task-1', title: 'Rewrite the changelog', archived: true });

    expect(
      channelMap.tasks.setArchived.request.safeParse({
        taskId: 'task-1',
        title: 'T',
        archived: true,
        extra: 'blocked',
      }).success
    ).toBe(false);
  });

  it('rejects a blank title, so no archived row can be unnameable', () => {
    expect(
      setTaskArchivedRequestSchema.safeParse({ ...row, archived: true, title: '' }).success
    ).toBe(false);
  });

  it('accepts a fixture id — the seeded rows are archivable too', () => {
    expect(
      setTaskArchivedRequestSchema.safeParse({
        taskId: 'sample-task-7',
        title: 'Sample',
        archived: true,
      }).success
    ).toBe(true);
  });

  it('answers both the mutation and the read with the whole archive set', () => {
    const value = { archived: [row] };
    expect(channelMap.tasks.setArchived.response.parse({ ok: true, value })).toEqual({
      ok: true,
      value,
    });
    expect(channelMap.tasks.listArchived.response.parse({ ok: true, value })).toEqual({
      ok: true,
      value,
    });
    expect(channelMap.tasks.listArchived.request.parse(undefined)).toBeUndefined();
  });

  it('bounds an archived row to an id, a title and a stamp', () => {
    expect(archivedTaskSchema.parse(row)).toEqual(row);
    expect(archivedTaskSchema.safeParse({ ...row, restoredAt: null }).success).toBe(false);
    expect(archivedTaskSchema.safeParse({ ...row, archivedAt: 'yesterday' }).success).toBe(false);
  });
});
