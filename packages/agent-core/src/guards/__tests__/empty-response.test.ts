import { describe, expect, it } from 'vitest';

import {
  DEFAULT_EMPTY_RESPONSE_THRESHOLD,
  EMPTY_RESPONSE_REASON,
  EmptyResponseGuard,
  type EmptyResponseObservation,
} from '../empty-response.js';

function observation(overrides: Partial<EmptyResponseObservation> = {}): EmptyResponseObservation {
  return {
    text: '',
    hasToolCalls: false,
    outputTokens: 0,
    signature: 'model-a|stop',
    ...overrides,
  };
}

describe('EmptyResponseGuard', () => {
  it('trips at the threshold of consecutive empty steps', () => {
    const guard = new EmptyResponseGuard();

    expect(DEFAULT_EMPTY_RESPONSE_THRESHOLD).toBe(2);
    expect(guard.observe(observation())).toBeNull();
    expect(guard.observe(observation())).toBe(EMPTY_RESPONSE_REASON);
  });

  it('counts whitespace-only text as empty', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ text: '   \n\t ' }))).toBeNull();
    expect(guard.observe(observation({ text: '\n\n' }))).toBe(EMPTY_RESPONSE_REASON);
  });

  it('clears the streak when the model says something', () => {
    const guard = new EmptyResponseGuard();

    guard.observe(observation());
    expect(guard.observe(observation({ text: 'here is the answer' }))).toBeNull();
    expect(guard.observe(observation())).toBeNull();
    expect(guard.observe(observation())).toBe(EMPTY_RESPONSE_REASON);
  });

  it('never counts a step that made a tool call', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ hasToolCalls: true }))).toBeNull();
    expect(guard.observe(observation({ hasToolCalls: true }))).toBeNull();
    expect(guard.observe(observation({ hasToolCalls: true }))).toBeNull();
  });

  it('does not count a reasoning-only step (hidden output is real generation)', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ generatedHiddenOutput: true }))).toBeNull();
    expect(guard.observe(observation({ generatedHiddenOutput: true }))).toBeNull();
  });

  it('cannot classify an observation the provider reported no usage for', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ outputTokens: undefined }))).toBeNull();
    expect(guard.observe(observation({ outputTokens: undefined }))).toBeNull();
  });

  it('is vetoed by positive reported output tokens', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ outputTokens: 12 }))).toBeNull();
    expect(guard.observe(observation({ outputTokens: 12 }))).toBeNull();
  });

  it('still trips when usage reports zero output tokens', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ outputTokens: 0 }))).toBeNull();
    expect(guard.observe(observation({ outputTokens: 0 }))).toBe(EMPTY_RESPONSE_REASON);
  });

  it('restarts the streak when the failure signature changes', () => {
    const guard = new EmptyResponseGuard();

    expect(guard.observe(observation({ signature: 'model-a|stop' }))).toBeNull();
    expect(guard.observe(observation({ signature: 'model-a|length' }))).toBeNull();
    expect(guard.observe(observation({ signature: 'model-a|length' }))).toBe(EMPTY_RESPONSE_REASON);
  });

  it('honours a configured threshold', () => {
    const guard = new EmptyResponseGuard(3);

    expect(guard.observe(observation())).toBeNull();
    expect(guard.observe(observation())).toBeNull();
    expect(guard.observe(observation())).toBe(EMPTY_RESPONSE_REASON);
  });

  it('falls back to a minimum threshold of one for a nonsense configuration', () => {
    const guard = new EmptyResponseGuard(0);

    expect(guard.observe(observation())).toBe(EMPTY_RESPONSE_REASON);
  });
});
