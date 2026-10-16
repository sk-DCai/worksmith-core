import { describe, expect, it } from 'vitest';
import { channelMap, createPublicError } from '../src/index.js';

const channel = channelMap.permissions.setAgentKey;
const request = {
  agentId: 'assistant',
  connectionId: 'connection-1',
  capabilities: { read: 'allow', write: 'ask', send: 'ask', delete: 'block' },
  readOnlyMode: false,
};
const grant = {
  ...request,
  id: 'agent-key-1',
  preferred: false,
  grantedAt: '2026-10-15T09:00:00.000Z',
  updatedAt: '2026-10-15T09:00:00.000Z',
};

describe('setAgentKey ifAbsent protocol', () => {
  it('accepts the additive precondition and preserves legacy requests and responses', () => {
    expect(channel.request.parse({ ...request, ifAbsent: true })).toEqual({
      ...request,
      ifAbsent: true,
    });
    expect(channel.request.parse(request)).toEqual(request);
    const legacy = { ok: true, value: { ok: true } };
    expect(channel.response.parse(legacy)).toEqual(legacy);
    expect(() => channel.request.parse({ ...request, ifAbsent: 'true' })).toThrow();
  });

  it.each([true, false])('round-trips created=%s with the durable grant', (created) => {
    const response = { ok: true, value: { ok: true, created, grant } };
    expect(channel.response.parse(response)).toEqual(response);
    expect(() => channel.response.parse({ ok: true, value: { ok: true, created } })).toThrow();
    expect(() => channel.response.parse({ ok: true, value: { ok: true, grant } })).toThrow();
  });

  it('reuses public error codes', () => {
    for (const code of [
      'validation_error',
      'not_found',
      'runtime_unavailable',
      'internal_boundary_error',
    ] as const) {
      const failure = { ok: false, error: createPublicError(code) };
      expect(channel.response.parse(failure)).toEqual(failure);
    }
  });
});
