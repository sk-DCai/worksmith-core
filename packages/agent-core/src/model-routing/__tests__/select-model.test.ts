import { describe, expect, it } from 'vitest';

import { type ModelRoutingPolicy, selectModel } from '../select-model.js';

const ROUTING_POLICY: ModelRoutingPolicy = {
  defaultModelByTask: {
    chat: 'local/chat',
    plan: 'router/plan',
    summary: 'router/summary',
    tool_assist: 'local/tool-assist',
  },
  candidateModelIds: ['router/vision', 'local/audio'],
  capabilitiesByModelId: {
    'local/chat': { image: false, file: false, audio: false },
    'router/plan': { image: false, file: true, audio: false },
    'router/summary': { image: false, file: false, audio: false },
    'local/tool-assist': { image: false, file: false, audio: false },
    'router/vision': { image: true, file: true, audio: false },
    'local/audio': { image: false, file: false, audio: true },
  },
};

describe('selectModel', () => {
  it('uses injected task defaults instead of embedded provider models', () => {
    expect(selectModel({ policy: ROUTING_POLICY, taskKind: 'chat' }).modelId).toBe('local/chat');
    expect(selectModel({ policy: ROUTING_POLICY, taskKind: 'plan' }).modelId).toBe('router/plan');
  });

  it('selects a configured capable candidate and never invents an unconfigured fallback', () => {
    expect(
      selectModel({
        policy: ROUTING_POLICY,
        taskKind: 'chat',
        requiredMediaKinds: ['image'],
      }).modelId
    ).toBe('router/vision');
    expect(() =>
      selectModel({
        policy: ROUTING_POLICY,
        taskKind: 'chat',
        requiredMediaKinds: ['image', 'audio'],
      })
    ).toThrow('no configured model supports required media');
  });

  it('rejects hints that are absent from the injected catalog', () => {
    expect(() =>
      selectModel({
        policy: ROUTING_POLICY,
        taskKind: 'chat',
        hintedModelId: 'unconfigured/model',
      })
    ).toThrow('model is not configured');
  });
});
