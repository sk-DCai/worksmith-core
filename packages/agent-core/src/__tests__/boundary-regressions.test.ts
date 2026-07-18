import { describe, expect, it } from 'vitest';

import { createInMemoryConnectionLookup } from '../approvals/in-memory-connection-lookup.js';
import { ArtifactDraftSchema } from '../artifact-promotion/artifact-draft.js';
import { SubagentResultSchema } from '../capability-boundary/subagent-contract.js';
import {
  attachToolResultSummarizer,
  getToolResultSummarizer,
} from '../capability-boundary/tool-evidence.js';
import { ModelUsageRecordSchema } from '../cost/cost-meter.js';
import { CredentialResultSchema } from '../credentials/credential-result.js';
import { createInMemoryCredentialBroker } from '../credentials/in-memory-credential-broker.js';
import { MemoryItemSchema } from '../memory/memory-store-port.js';
import { createPromptRegistry } from '../prompts/prompt-registry.js';

describe('immutable public snapshots', () => {
  it('isolates connection seeds, listings, and lookup results', async () => {
    const lookup = createInMemoryConnectionLookup();
    const scopes = ['gmail.read'];
    lookup.seed(
      { agentId: 'agent-1', appSlug: 'gmail' },
      {
        appSlug: 'gmail',
        connectionId: 'connection-1',
        status: 'active',
        scopes,
      }
    );
    scopes.push('gmail.injected');

    const listed = lookup.list();
    const firstLookup = await lookup.lookup({ agentId: 'agent-1', appSlug: 'gmail' });
    expect(Object.isFrozen(listed)).toBe(true);
    const listedEntry = listed[0];
    expect(listedEntry).toBeDefined();
    if (!listedEntry) return;
    expect(Object.isFrozen(listedEntry)).toBe(true);
    expect(Object.isFrozen(listedEntry.result.scopes)).toBe(true);
    expect(() => (listedEntry.result.scopes as string[]).push('gmail.mutate')).toThrow();
    expect(firstLookup).toMatchObject({ ok: true, value: { scopes: ['gmail.read'] } });

    const secondLookup = await lookup.lookup({ agentId: 'agent-1', appSlug: 'gmail' });
    if (firstLookup.ok && secondLookup.ok) {
      expect(secondLookup.value).not.toBe(firstLookup.value);
      expect(Object.isFrozen(secondLookup.value)).toBe(true);
    }
  });

  it('returns fresh frozen credential snapshots and rejects unsafe expiry values', async () => {
    const broker = createInMemoryCredentialBroker({
      clock: () => 1_000,
      ttlMs: 500,
      idFactory: () => 'credential-1',
    });
    const request = {
      type: 'oauth_app_connection' as const,
      requestId: 'request-1',
      scope: { agentId: 'agent-1', runId: 'run-1' },
    };
    const first = await broker.requestCredential(request);
    const second = await broker.requestCredential(request);
    expect(first.ok && Object.isFrozen(first.value)).toBe(true);
    if (first.ok && second.ok) expect(second.value).not.toBe(first.value);

    const unsafeBroker = createInMemoryCredentialBroker({
      clock: () => Number.MAX_SAFE_INTEGER,
      ttlMs: 1,
      idFactory: () => 'credential-unsafe',
    });
    const unsafe = await unsafeBroker.requestCredential({ ...request, requestId: 'unsafe' });
    expect(unsafe).toMatchObject({ ok: false, error: { kind: 'internal' } });
  });

  it('deep-freezes prompt templates on storage and retrieval', () => {
    const slots = ['system_rules'] as const;
    const registry = createPromptRegistry([{ id: 'agent_prompt', slots: [...slots] }]);
    const first = registry.get('agent_prompt');
    expect(first).toBeDefined();
    if (!first) return;
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.slots)).toBe(true);
    expect(() => (first.slots as string[]).push('memory_digest')).toThrow();

    const second = registry.get('agent_prompt');
    expect(second).not.toBe(first);
    expect(registry.list()[0]?.slots).toEqual(['system_rules']);
  });
});

describe('non-mutating tool evidence decoration', () => {
  it('decorates a frozen tool without modifying the caller object', () => {
    const definition = Object.freeze({ description: 'read a file' });
    const summarizer = () => ({ title: 'Read', text: 'Read a file' });

    const decorated = attachToolResultSummarizer(definition, summarizer);

    expect(decorated).not.toBe(definition);
    expect(getToolResultSummarizer(definition)).toBeUndefined();
    expect(getToolResultSummarizer(decorated)).toBe(summarizer);
  });
});

describe('safe integer boundaries', () => {
  const unsafeInteger = Number.MAX_SAFE_INTEGER + 1;

  it('rejects unsafe accounting, timestamp, byte-count, and duration values', () => {
    expect(
      ModelUsageRecordSchema.safeParse({
        agentId: 'agent-1',
        runId: 'run-1',
        modelId: 'local/model',
        inputTokens: unsafeInteger,
      }).success
    ).toBe(false);
    expect(
      CredentialResultSchema.safeParse({
        kind: 'token_lease',
        leaseId: 'lease-1',
        scope: 'agent-1:run-1',
        expiresAt: unsafeInteger,
      }).success
    ).toBe(false);
    expect(MemoryItemSchema.shape.createdAt.safeParse(unsafeInteger).success).toBe(false);
    expect(MemoryItemSchema.shape.updatedAt.safeParse(unsafeInteger).success).toBe(false);
    expect(MemoryItemSchema.shape.pinnedAt.safeParse(unsafeInteger).success).toBe(false);
    expect(MemoryItemSchema.shape.lastConfirmedAt.safeParse(unsafeInteger).success).toBe(false);
    expect(MemoryItemSchema.shape.supersededAt.safeParse(unsafeInteger).success).toBe(false);
    expect(
      ArtifactDraftSchema.safeParse({
        agentId: 'agent-1',
        title: 'Report',
        kind: 'document',
        mimeType: 'text/plain',
        sizeBytes: unsafeInteger,
        sourceTool: 'write_file',
        provenance: { agentRunId: 'run-1', resultRefId: 'result-1' },
      }).success
    ).toBe(false);
    expect(
      SubagentResultSchema.safeParse({
        subagentRunId: 'subagent-1',
        summary: 'done',
        resultRefIds: [],
        durationMs: unsafeInteger,
        terminated: false,
      }).success
    ).toBe(false);
  });
});
