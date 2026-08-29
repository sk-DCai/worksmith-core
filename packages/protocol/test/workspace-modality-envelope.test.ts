import { describe, expect, it } from 'vitest';
import {
  storedWorkspaceModelConfigurationSchema,
  WORKSPACE_MODEL_CONFIGURATION_VERSION,
  workspaceModelConfigurationSchema,
} from '../src/entities/workspace-settings.js';

/**
 * The workspace media defaults ride the EXISTING `default_pins_json` envelope
 * rather than a tenth column, so the whole feature's back-compat story is this
 * reader (L3; L0 contract §1). Two stored shapes predate it — the legacy bare
 * pin map and the v1 envelope with no `modalities` key — and both must read as
 * "this workspace has never configured a media default", which is a different
 * fact from an error and a different fact from a default of nothing.
 */

const reasoningPin = { sourceId: 'src-1', modelId: 'claude-sonnet-4-5', effort: null };
const speech = { providerId: 'openai', modelId: 'tts-1' } as const;

describe('workspace model-configuration envelope', () => {
  it('reads a legacy bare pin map as an envelope with no media defaults', () => {
    const decoded = storedWorkspaceModelConfigurationSchema.parse({ reasoning: reasoningPin });

    expect(decoded).toEqual({
      schemaVersion: WORKSPACE_MODEL_CONFIGURATION_VERSION,
      defaults: { reasoning: reasoningPin },
      tools: {},
      modalities: {},
    });
  });

  it('reads a v1 envelope written before L3 — the version does not move', () => {
    const decoded = storedWorkspaceModelConfigurationSchema.parse({
      schemaVersion: 1,
      defaults: null,
      tools: {},
    });

    expect(decoded.modalities).toEqual({});
    expect(decoded.schemaVersion).toBe(WORKSPACE_MODEL_CONFIGURATION_VERSION);
  });

  it('round-trips media defaults alongside the pins and tool slots', () => {
    const envelope = {
      schemaVersion: 1,
      defaults: { reasoning: reasoningPin },
      tools: {},
      modalities: { tts: speech },
    };

    expect(storedWorkspaceModelConfigurationSchema.parse(envelope)).toEqual(envelope);
  });

  it('refuses a media default that is not a provider+model pair', () => {
    expect(() =>
      workspaceModelConfigurationSchema.parse({
        schemaVersion: 1,
        defaults: null,
        tools: {},
        modalities: { tts: { providerId: 'openai' } },
      })
    ).toThrowError();
  });

  it('refuses `chat` as a workspace media default — the chat pair is single-sourced', () => {
    expect(() =>
      workspaceModelConfigurationSchema.parse({
        schemaVersion: 1,
        defaults: null,
        tools: {},
        modalities: { chat: speech },
      })
    ).toThrowError();
  });
});
