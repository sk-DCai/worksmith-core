import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_SETTINGS_DEFAULTS,
  workspaceSettingsPatchSchema,
  workspaceSettingsSchema,
} from '../src/entities/workspace-settings.js';
import { channelMap } from '../src/ipc/channel-map.js';

describe('workspace main-bot contract', () => {
  it('preserves omitted fields, distinguishes null clearing and accepts an exact bot ID', () => {
    expect(workspaceSettingsPatchSchema.parse({})).toEqual({});
    expect(workspaceSettingsPatchSchema.parse({ mainAgentId: null })).toEqual({
      mainAgentId: null,
    });
    expect(workspaceSettingsPatchSchema.parse({ mainAgentId: 'bot' })).toEqual({
      mainAgentId: 'bot',
    });
    expect(WORKSPACE_SETTINGS_DEFAULTS.mainAgentId).toBe('assistant');
  });
  it('keeps older read payloads compatible but refuses invalid IDs/extra authority fields and stale token shapes', () => {
    const { mainAgentId: _legacyMissing, ...legacy } = WORKSPACE_SETTINGS_DEFAULTS;
    expect(
      workspaceSettingsSchema.parse({
        ...legacy,
        version: 1,
        createdAt: '2026-10-13T20:00:00.000Z',
        updatedAt: '2026-10-13T20:00:00.000Z',
      }).mainAgentId
    ).toBeUndefined();
    for (const patch of [
      { mainAgentId: '' },
      { mainAgentId: 1 },
      { mainAgentId: 'bot', grant: true },
    ])
      expect(workspaceSettingsPatchSchema.safeParse(patch).success).toBe(false);
    expect(
      channelMap.workspace.patchSettings.request.safeParse({
        patch: { mainAgentId: 'bot' },
        expectedVersion: 0,
      }).success
    ).toBe(false);
  });
});
