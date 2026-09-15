import { describe, expect, it } from 'vitest';
import {
  approvalInboxItemSchema,
  approvalRequestSchema,
  channelMap,
  providerDescriptorSchema,
} from '../src/index.js';

const timestamp = '2026-07-21T09:00:00.000Z';

/**
 * ADDENDUM #4: W2-shaped descriptors persisted before W3's runId/agentId fields
 * existed must still parse, and the additive approvalRequest fields must be
 * optional so the existing W1 producer keeps compiling.
 */
describe('providerDescriptorSchema W2 back-compat', () => {
  const w2Descriptor = {
    providerId: 'ollama',
    modelId: 'qwen2.5-coder:7b',
    keyReference: 'keychain:provider:ollama-no-credential',
    options: {},
  };

  it('parses a W2 descriptor that omits runId and agentId', () => {
    const parsed = providerDescriptorSchema.parse(w2Descriptor);
    expect(parsed.runId).toBeUndefined();
    expect(parsed.agentId).toBeUndefined();
  });

  it('parses a W3 descriptor stamped with runId and agentId', () => {
    const parsed = providerDescriptorSchema.parse({
      ...w2Descriptor,
      runId: 'runtime-run-abc123',
      agentId: 'assistant',
    });
    expect(parsed.runId).toBe('runtime-run-abc123');
    expect(parsed.agentId).toBe('assistant');
  });

  it('rejects a runId with an unsafe character', () => {
    expect(() =>
      providerDescriptorSchema.parse({ ...w2Descriptor, runId: 'bad id/../etc' })
    ).toThrow();
  });

  it('rejects unknown keys (strict) even with the new optional fields present', () => {
    expect(() =>
      providerDescriptorSchema.parse({ ...w2Descriptor, runId: 'r-1', extra: true })
    ).toThrow();
  });
});

describe('approvalRequestSchema W1 back-compat', () => {
  const w1Request = {
    id: 'approval-1',
    runId: 'runtime-run-1',
    toolName: 'fs.write',
    riskProfile: 'high' as const,
    summary: 'Allow fs.write to continue this run?',
    redactedArgs: {},
    requestedAt: timestamp,
  };

  it('parses a W1-shaped request that omits every W3 field', () => {
    const parsed = approvalRequestSchema.parse(w1Request);
    expect(parsed.permissionKey).toBeUndefined();
    expect(parsed.status).toBeUndefined();
    expect(parsed.resolvedAt).toBeUndefined();
    expect(parsed.rememberScope).toBeNull();
  });

  it('parses a W3-enriched request', () => {
    const parsed = approvalRequestSchema.parse({
      ...w1Request,
      permissionKey: 'fs.write',
      agentId: 'assistant',
      taskId: 'task-1',
      question: 'Save a new file hero-copy.md in ~/Design/?',
      status: 'waiting',
      resolvedAt: null,
    });
    expect(parsed.status).toBe('waiting');
    expect(parsed.question).toBe('Save a new file hero-copy.md in ~/Design/?');
  });

  it('rejects an out-of-range status', () => {
    expect(() => approvalRequestSchema.parse({ ...w1Request, status: 'pending' })).toThrow();
  });

  it('accepts only the display-safe chat/thread witness', () => {
    expect(approvalRequestSchema.parse({ ...w1Request, rememberScope: 'chat' }).rememberScope).toBe(
      'chat'
    );
    expect(
      approvalRequestSchema.parse({ ...w1Request, rememberScope: 'thread' }).rememberScope
    ).toBe('thread');
    expect(() =>
      approvalRequestSchema.parse({ ...w1Request, rememberScope: 'chat-scope-secret' })
    ).toThrow();
  });

  it('rejects unknown keys (strict)', () => {
    expect(() => approvalRequestSchema.parse({ ...w1Request, extra: true })).toThrow();
  });
});

describe('approvalInboxItemSchema', () => {
  const valid = {
    id: 'approval-1',
    runId: 'runtime-run-1',
    taskId: 'task-1',
    agentId: 'assistant',
    toolName: 'fs.write',
    permissionKey: 'fs.write',
    riskProfile: 'high' as const,
    question: 'Save a new file hero-copy.md?',
    redactedArgs: {},
    requestedAt: timestamp,
  };

  it('parses a display-safe inbox item', () => {
    const parsed = approvalInboxItemSchema.parse(valid);
    expect(parsed.rememberScope).toBeNull();
    expect(parsed.conversationId).toBeUndefined();
  });

  it('preserves an additive transcript conversation id and validates its boundary', () => {
    expect(
      approvalInboxItemSchema.parse({ ...valid, conversationId: 'conv-agent-assistant' })
        .conversationId
    ).toBe('conv-agent-assistant');
    expect(() => approvalInboxItemSchema.parse({ ...valid, conversationId: '' })).toThrow();
  });

  it('requires question and taskId (no W1 optionality on the inbox surface)', () => {
    const { question: _q, ...withoutQuestion } = valid;
    expect(() => approvalInboxItemSchema.parse(withoutQuestion)).toThrow();
    const { taskId: _t, ...withoutTask } = valid;
    expect(() => approvalInboxItemSchema.parse(withoutTask)).toThrow();
  });
});

describe('agent.resolveApproval grantMode back-compat', () => {
  const channel = channelMap.agent.resolveApproval;
  const baseRequest = {
    clientRequestId: 'req-1',
    runId: 'runtime-run-1',
    approvalId: 'approval-1',
    approved: true,
    token: 'a-valid-approval-token-value-123456',
  };

  it('defaults grantMode to once when omitted (existing W1 callers)', () => {
    const parsed = channel.request.parse(baseRequest);
    expect(parsed.grantMode).toBe('once');
  });

  it('accepts an explicit always grantMode', () => {
    const parsed = channel.request.parse({ ...baseRequest, grantMode: 'always' });
    expect(parsed.grantMode).toBe('always');
  });

  it('rejects an out-of-range grantMode', () => {
    expect(() => channel.request.parse({ ...baseRequest, grantMode: 'forever' })).toThrow();
  });
});
