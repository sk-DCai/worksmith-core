import { describe, expect, it } from 'vitest';
import { agentActivityEntrySchema, approvalRequestSchema, channelMap } from '../src/index.js';

const requestedAt = '2026-09-15T09:00:00.000Z';
const resolvedAt = '2026-09-15T09:01:00.000Z';
const approval = {
  id: 'approval-1',
  runId: 'runtime-run-1',
  toolName: 'fs.write',
  riskProfile: 'high' as const,
  summary: 'Save the digest?',
  requestedAt,
};
const activity = {
  id: 'approval:approval-1',
  kind: 'approval' as const,
  verb: 'asked',
  target: 'fs.write',
  detail: 'Save the digest?',
  status: 'ok' as const,
  reason: null,
  taskId: 'task-1',
  runId: 'runtime-run-1',
  occurredAt: requestedAt,
};

describe.each([
  { name: 'approval request', schema: approvalRequestSchema, legacy: approval },
  { name: 'approval activity', schema: agentActivityEntrySchema, legacy: activity },
])('$name settlement contract', ({ schema, legacy }) => {
  it('accepts legacy omission without inventing a decision scope or time', () => {
    const parsed = schema.parse(legacy);
    expect(parsed.grantMode).toBeUndefined();
    expect(parsed.resolvedAt).toBeUndefined();
  });

  it.each([
    'once',
    'task',
    'chat',
    'always',
  ] as const)('preserves the recorded %s decision and its settlement time', (grantMode) => {
    expect(schema.parse({ ...legacy, grantMode, resolvedAt })).toMatchObject({
      grantMode,
      resolvedAt,
    });
  });

  it('preserves explicit nulls for an unresolved request', () => {
    expect(schema.parse({ ...legacy, grantMode: null, resolvedAt: null })).toMatchObject({
      grantMode: null,
      resolvedAt: null,
    });
  });

  it('preserves a legacy settlement without guessing its scope', () => {
    expect(schema.parse({ ...legacy, grantMode: null, resolvedAt })).toMatchObject({
      grantMode: null,
      resolvedAt,
    });
  });

  it('rejects unknown scopes and malformed settlement timestamps', () => {
    expect(schema.safeParse({ ...legacy, grantMode: 'workspace' }).success).toBe(false);
    expect(schema.safeParse({ ...legacy, resolvedAt: 'yesterday' }).success).toBe(false);
  });
});

it('carries answered-card fields through the agents.listActivity response boundary', () => {
  const parsed = channelMap.agents.listActivity.response.parse({
    ok: true,
    value: {
      agentId: 'assistant',
      entries: [{ ...activity, grantMode: 'task', resolvedAt }],
    },
  });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error('Expected an activity page');
  expect(parsed.value.entries[0]).toMatchObject({ grantMode: 'task', resolvedAt });
});
