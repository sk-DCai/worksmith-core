import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/index.js';

describe('notification channels', () => {
  it('validates settings both ways and rejects unknown keys', () => {
    expect(
      channelMap.shell.updateNotificationSettings.request.parse({ turnCompletion: 'never' })
    ).toEqual({ turnCompletion: 'never' });
    expect(() =>
      channelMap.shell.updateNotificationSettings.request.parse({ unexpected: true })
    ).toThrow();
    expect(() =>
      channelMap.shell.getNotificationSettings.response.parse({
        ok: true,
        value: {
          settings: {
            turnCompletion: 'only-when-unfocused',
            enablePermissionNotifications: true,
            enableQuestionNotifications: true,
          },
          deliveryStatus: 'unsupported',
        },
      })
    ).not.toThrow();
  });

  it('requires the exact durable run identity on click-through targets', () => {
    const response = {
      ok: true as const,
      value: {
        target: { runId: 'run-1', taskId: 'task-1', agentId: 'agent-1' },
      },
    };
    expect(channelMap.shell.consumeNotificationClick.response.parse(response)).toEqual(response);
    expect(() =>
      channelMap.shell.consumeNotificationClick.response.parse({
        ok: true,
        value: { target: { taskId: 'task-1', agentId: 'agent-1' } },
      })
    ).toThrow();
  });
});
