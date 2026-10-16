import { describe, expect, it } from 'vitest';
import { agentKeySchema, channelMap } from '../src/index.js';

const grant = {
  id: 'key-1',
  agentId: 'assistant',
  connectionId: 'connection-1',
  capabilities: { read: 'allow', write: 'block', send: 'block', delete: 'block' },
  readOnlyMode: true,
  preferred: false,
  grantedAt: '2026-10-15T09:00:00.000Z',
  updatedAt: '2026-10-15T09:00:00.000Z',
};
const request = { agentId: grant.agentId, connectionId: grant.connectionId };

describe('atomic agent-key patch contract', () => {
  it.each([
    { field: 'capability', capability: 'read', value: 'block' },
    { field: 'capability', capability: 'write', value: 'ask' },
    { field: 'capability', capability: 'send', value: 'allow' },
    { field: 'capability', capability: 'delete', value: 'block' },
    { field: 'readOnlyMode', value: true },
    { field: 'readOnlyMode', value: false },
    { field: 'preferred', value: true },
  ])('accepts exactly one field: %j', (patch) => {
    expect(channelMap.permissions.patchAgentKey.request.parse({ ...request, patch })).toEqual({
      ...request,
      patch,
    });
  });

  it.each([
    {},
    { field: 'capability', capability: 'execute', value: 'allow' },
    { field: 'capability', capability: 'read', value: 'inherit' },
    { field: 'capability', capability: 'read', value: 'block', preferred: true },
    { field: 'readOnlyMode', value: true, capabilities: grant.capabilities },
    { field: 'preferred', value: 'true' },
    { field: 'tool', value: 'block' },
  ])('refuses malformed or multi-field patches: %j', (patch) => {
    expect(
      channelMap.permissions.patchAgentKey.request.safeParse({ ...request, patch }).success
    ).toBe(false);
  });

  it('refuses unknown request fields instead of stripping them', () => {
    expect(
      channelMap.permissions.patchAgentKey.request.safeParse({
        ...request,
        patch: { field: 'preferred', value: true },
        capabilities: grant.capabilities,
      }).success
    ).toBe(false);
  });

  it('returns the full updated grant in a strict public envelope', () => {
    const response = { ok: true, value: { grant } };
    expect(channelMap.permissions.patchAgentKey.response.parse(response)).toEqual(response);
    for (const extra of [
      { ...response, unexpected: true },
      { ...response, value: { grant, unexpected: true } },
      { ...response, value: { grant: { ...grant, unexpected: true } } },
      {
        ...response,
        value: { grant: { ...grant, capabilities: { ...grant.capabilities, execute: 'allow' } } },
      },
    ])
      expect(channelMap.permissions.patchAgentKey.response.safeParse(extra).success).toBe(false);
  });

  it.each([
    'grant',
    'capabilities',
  ])('refuses unknown ifAbsent response %s fields while retaining legacy entity parsing', (where) => {
    const malformed =
      where === 'grant'
        ? { ...grant, unexpected: true }
        : { ...grant, capabilities: { ...grant.capabilities, execute: 'allow' } };
    expect(agentKeySchema.safeParse(malformed).success).toBe(true);
    expect(
      channelMap.permissions.setAgentKey.response.safeParse({
        ok: true,
        value: { ok: true, created: false, grant: malformed },
      }).success
    ).toBe(false);
  });

  it.each([
    'readOnlyMode',
    'preferred',
  ])('requires response field %s instead of inventing defaults', (field) => {
    const incomplete = Object.fromEntries(Object.entries(grant).filter(([key]) => key !== field));
    expect(
      channelMap.permissions.setAgentKey.response.safeParse({
        ok: true,
        value: { ok: true, created: true, grant: incomplete },
      }).success
    ).toBe(false);
  });
});
