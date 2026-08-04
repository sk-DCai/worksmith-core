import { describe, expect, it } from 'vitest';
import {
  channelMap,
  createEventTriggerRequestSchema,
  createScheduleRequestSchema,
  externalEventDeliverySchema,
  RUNTIME_LIMITS,
  SKILL_SETTINGS_LIMITS,
  serializedByteLength,
  triggerRateCapSchema,
} from '../src/index.js';

const schedule = {
  title: 'Daily brief',
  cron: '0 9 * * 1-5',
  prompt: 'Prepare the daily brief.',
  timeZone: 'Asia/Karachi',
  agentId: 'assistant',
  projectId: null,
  executionMode: 'standalone',
  rateCap: { maxRuns: 2, windowMs: 60_000 },
  enabled: true,
} as const;

describe('W6 public channels', () => {
  it('accepts bounded schedule input and rejects unknown fields and invalid zones', () => {
    expect(channelMap.automation.createSchedule.request.parse(schedule)).toEqual(schedule);
    expect(
      channelMap.automation.createSchedule.request.safeParse({ ...schedule, secret: 'blocked' })
        .success
    ).toBe(false);
    expect(
      channelMap.automation.createSchedule.request.safeParse({
        ...schedule,
        timeZone: 'Nowhere/Invalid',
      }).success
    ).toBe(false);
  });

  it('keeps shared rate caps broad but rejects unsafe operational windows at W6 creates', () => {
    const extreme = { maxRuns: 1, windowMs: Number.MAX_SAFE_INTEGER };
    expect(triggerRateCapSchema.safeParse(extreme).success).toBe(true);
    expect(createScheduleRequestSchema.safeParse({ ...schedule, rateCap: extreme }).success).toBe(
      false
    );
    expect(
      createEventTriggerRequestSchema.safeParse({
        title: 'Event follow-up',
        connectionId: 'connection-1',
        eventName: 'meeting.ended',
        prompt: 'Prepare a follow-up.',
        agentId: 'assistant',
        projectId: null,
        executionMode: 'standalone',
        batchEvents: true,
        batchWindowMs: 1_000,
        batchMaxCount: 25,
        rateCap: extreme,
        enabled: true,
      }).success
    ).toBe(false);
  });

  it('does not expose external delivery on the renderer channel map', () => {
    expect(channelMap.automation).not.toHaveProperty('receiveEvent');
  });

  it('declares a strict completed-work inbox and mark-read action', () => {
    const item = {
      id: 'inbox-1',
      taskId: 'task-1',
      runId: 'run-1',
      agentId: 'assistant',
      agentName: 'Assistant',
      title: 'Daily brief',
      howStarted: 'schedule',
      triggerProvenance: 'Started by: Daily brief',
      outcome: 'completed',
      completedAt: '2026-07-23T08:00:00.000Z',
      readAt: null,
      unread: true,
    } as const;
    expect(
      channelMap.automation.list.response.safeParse({
        ok: true,
        value: { schedules: [], triggers: [], inbox: [item] },
      }).success
    ).toBe(true);
    expect(
      channelMap.automation.list.response.safeParse({
        ok: true,
        value: { schedules: [], triggers: [], inbox: [{ ...item, extra: true }] },
      }).success
    ).toBe(false);
    expect(
      channelMap.automation.markInboxRead.request.safeParse({ itemId: item.id, extra: true })
        .success
    ).toBe(false);
    expect(
      channelMap.automation.markInboxRead.response.safeParse({ ok: true, value: { item } }).success
    ).toBe(true);
  });

  it('carries last-run outcomes on the list additively, defaulting to none', () => {
    const lastRun = {
      arrangementId: 'schedule-1',
      arrangementKind: 'schedule',
      state: 'refused',
      dispositionCode: 'credential_unavailable',
      occurredAt: '2026-07-23T08:00:00.000Z',
      runtimeRunId: null,
      taskId: 'task-1',
    } as const;
    // A caller that predates the enrichment still parses, and reads an empty list.
    const withoutLastRuns = channelMap.automation.list.response.parse({
      ok: true,
      value: { schedules: [], triggers: [], inbox: [] },
    });
    expect(withoutLastRuns).toEqual({
      ok: true,
      value: { schedules: [], triggers: [], inbox: [], lastRuns: [] },
    });
    expect(
      channelMap.automation.list.response.safeParse({
        ok: true,
        value: { schedules: [], triggers: [], inbox: [], lastRuns: [lastRun] },
      }).success
    ).toBe(true);
    expect(
      channelMap.automation.list.response.safeParse({
        ok: true,
        value: { schedules: [], triggers: [], inbox: [], lastRuns: [{ ...lastRun, extra: true }] },
      }).success
    ).toBe(false);
    expect(
      channelMap.automation.list.response.safeParse({
        ok: true,
        value: {
          schedules: [],
          triggers: [],
          inbox: [],
          lastRuns: [{ ...lastRun, dispositionCode: 'not-a-code' }],
        },
      }).success
    ).toBe(false);
  });

  it('declares strict pause/resume and delete actions for one arrangement', () => {
    expect(
      channelMap.automation.setEnabled.request.parse({ id: 'schedule-1', enabled: false })
    ).toEqual({ id: 'schedule-1', enabled: false });
    expect(
      channelMap.automation.setEnabled.request.safeParse({
        id: 'schedule-1',
        enabled: false,
        extra: true,
      }).success
    ).toBe(false);
    expect(channelMap.automation.setEnabled.request.safeParse({ id: 'schedule-1' }).success).toBe(
      false
    );
    expect(
      channelMap.automation.setEnabled.response.safeParse({
        ok: true,
        value: { schedule: null, trigger: null },
      }).success
    ).toBe(true);
    expect(channelMap.automation.delete.request.parse({ id: 'trigger-1' })).toEqual({
      id: 'trigger-1',
    });
    expect(
      channelMap.automation.delete.response.safeParse({
        ok: true,
        value: { deletedScheduleId: 'schedule-1', deletedTriggerId: 'trigger-1' },
      }).success
    ).toBe(true);
    expect(
      channelMap.automation.delete.response.safeParse({
        ok: true,
        value: { deletedScheduleId: 'schedule-1' },
      }).success
    ).toBe(false);
  });

  it('keeps trusted external deliveries flat, bounded, and strict', () => {
    const delivery = {
      triggerId: 'trigger-1',
      deliveryId: 'delivery-1',
      occurredAt: '2026-07-23T08:00:00.000Z',
      payload: { title: 'Planning', attendeeCount: 4 },
    };
    expect(externalEventDeliverySchema.parse(delivery)).toEqual(delivery);
    expect(
      externalEventDeliverySchema.safeParse({
        ...delivery,
        payload: { nested: { unsafe: true } },
      }).success
    ).toBe(false);
    expect(
      externalEventDeliverySchema.safeParse({ ...delivery, signature: 'blocked' }).success
    ).toBe(false);
    expect(
      externalEventDeliverySchema.safeParse({
        ...delivery,
        payload: { authorization: 'must-not-cross' },
      }).success
    ).toBe(false);
  });

  it('strictly validates lifecycle writes and analytics responses', () => {
    expect(
      channelMap.tasks.updateLifecycle.request.safeParse({
        taskId: 'task-1',
        lifecycle: 'accepted',
        extra: true,
      }).success
    ).toBe(false);
    expect(
      channelMap.analytics.read.response.safeParse({
        ok: true,
        value: { generatedAt: '2026-07-23T08:00:00.000Z', agents: [], recentWork: [], extra: true },
      }).success
    ).toBe(false);
  });

  it('keeps the maximum skill-settings decision set inside the response byte cap', () => {
    const maxId = (prefix: string, index: number) =>
      `${prefix}${String(index).padStart(RUNTIME_LIMITS.idCharacters - 1, '0')}`;
    const settings = {
      enablement: Array.from({ length: SKILL_SETTINGS_LIMITS.enablementRows }, (_, index) => ({
        skillKey: maxId('e', index),
        enabled: true,
      })),
      attachments: Array.from({ length: SKILL_SETTINGS_LIMITS.attachmentRows }, (_, index) => ({
        agentId: maxId('a', index),
        skillKey: maxId('s', index),
        attached: true,
      })),
    };
    const response = { ok: true as const, value: { settings } };

    expect(serializedByteLength(response)).toBeLessThanOrEqual(RUNTIME_LIMITS.responseBytes);
    expect(channelMap.skills.setAgentAttachment.response.safeParse(response).success).toBe(true);
  });
});
