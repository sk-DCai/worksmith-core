import { describe, expect, it } from 'vitest';
import { channelMap } from '../src/index.js';

const timestamp = '2026-07-21T09:00:00.000Z';
const ok = <T>(value: T) => ({ ok: true as const, value });

const validFolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/test/Design',
  read: true,
  write: true,
  grantedAt: timestamp,
};

const validCapabilities = {
  read: 'allow' as const,
  write: 'ask' as const,
  send: 'block' as const,
  delete: 'block' as const,
};

describe('approvals namespace', () => {
  const channel = channelMap.approvals.listInbox;

  it('takes no request', () => {
    expect(() => channel.request.parse(undefined)).not.toThrow();
  });

  it('accepts an empty inbox', () => {
    expect(() => channel.response.parse({ items: [] })).not.toThrow();
  });

  it('accepts a populated inbox', () => {
    expect(() =>
      channel.response.parse({
        items: [
          {
            id: 'approval-1',
            runId: 'runtime-run-1',
            taskId: 'task-1',
            agentId: 'assistant',
            toolName: 'fs.write',
            permissionKey: 'fs.write',
            riskProfile: 'high',
            question: 'Save a new file?',
            redactedArgs: {},
            requestedAt: timestamp,
          },
        ],
      })
    ).not.toThrow();
  });
});

describe('permissions namespace', () => {
  it('getEffectiveAccess round-trips apps and machine access', () => {
    const channel = channelMap.permissions.getEffectiveAccess;
    expect(() => channel.request.parse({ agentId: 'assistant' })).not.toThrow();
    expect(() =>
      channel.response.parse({
        apps: [
          {
            connectionId: 'conn-1',
            label: 'Design drive',
            capabilities: validCapabilities,
            readOnlyMode: false,
          },
        ],
        machine: { folders: [validFolderGrant], posture: 'ask-before-changes' },
      })
    ).not.toThrow();
  });

  /**
   * L6 F8 selection. Both halves are back-compatible on purpose: a workspace
   * that has never held two accounts of one toolkit keeps sending and receiving
   * exactly the shapes it sent before, and absent reads as "identity unknown,
   * nobody has chosen" rather than as a validation failure.
   */
  it('carries the account identity and the choice, and both stay optional', () => {
    const channel = channelMap.permissions.getEffectiveAccess;
    const row = {
      connectionId: 'conn-1',
      label: 'Gmail account 2',
      capabilities: validCapabilities,
      readOnlyMode: false,
    };
    expect(() =>
      channel.response.parse({
        apps: [{ ...row, vendorAccountId: 'ca_gmail_personal', preferred: true }],
        machine: { folders: [validFolderGrant], posture: 'ask-before-changes' },
      })
    ).not.toThrow();
    expect(() =>
      channel.response.parse({
        apps: [{ ...row, vendorAccountId: '' }],
        machine: { folders: [validFolderGrant], posture: 'ask-before-changes' },
      })
    ).not.toThrow();

    const setAgentKey = channelMap.permissions.setAgentKey.request;
    const write = {
      agentId: 'assistant',
      connectionId: 'conn-1',
      capabilities: validCapabilities,
      readOnlyMode: false,
    };
    // Omitted is a bucket edit that says nothing about the choice; present is a
    // selection. Both are legal, and nothing else is.
    expect(() => setAgentKey.parse(write)).not.toThrow();
    expect(() => setAgentKey.parse({ ...write, preferred: true })).not.toThrow();
    expect(() => setAgentKey.parse({ ...write, preferred: 'yes' })).toThrow();
  });

  it('setFolderGrant returns a folder grant', () => {
    const channel = channelMap.permissions.setFolderGrant;
    expect(() =>
      channel.request.parse({
        agentId: 'assistant',
        path: '/Users/test/Design',
        read: true,
        write: false,
      })
    ).not.toThrow();
    expect(() => channel.response.parse(ok({ grant: validFolderGrant }))).not.toThrow();
  });

  it('setPosture accepts only a known posture', () => {
    const channel = channelMap.permissions.setPosture;
    expect(() =>
      channel.request.parse({ agentId: 'assistant', posture: 'full-access' })
    ).not.toThrow();
    expect(() => channel.request.parse({ agentId: 'assistant', posture: 'nope' })).toThrow();
  });

  it('listGrants returns standing grants', () => {
    const channel = channelMap.permissions.listGrants;
    expect(() =>
      channel.response.parse({
        grants: [
          {
            id: 'grant-1',
            agentId: 'assistant',
            sourceApprovalId: 'approval-1',
            category: 'file_write',
            permissionKey: 'fs.write',
            pattern: '~/Design/**',
            commandFamily: null,
            constraints: null,
            createdAt: timestamp,
            expiresAt: null,
          },
        ],
      })
    ).not.toThrow();
  });

  it('rejects a permissions request carrying unknown keys (strict)', () => {
    expect(() =>
      channelMap.permissions.getEffectiveAccess.request.parse({ agentId: 'assistant', extra: 1 })
    ).toThrow();
  });
});

describe('footprints namespace', () => {
  const fileFootprint = {
    id: 'footprint-1',
    taskId: 'task-1',
    runId: 'runtime-run-1',
    agentId: 'assistant',
    scope: 'file' as const,
    connectionId: null,
    target: '/Users/test/Design/hero.md',
    classification: 'created' as const,
    diffstat: { adds: 3, dels: 0 },
    approvalsAsked: 1,
    approvalsGranted: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  it('listForTask returns file footprints', () => {
    const channel = channelMap.footprints.listForTask;
    expect(() => channel.request.parse({ taskId: 'task-1' })).not.toThrow();
    expect(() => channel.response.parse({ footprints: [fileFootprint] })).not.toThrow();
  });

  it('bounds transcript artifact references and rejects duplicate runtime ids', () => {
    const channel = channelMap.footprints.listTranscriptArtifacts;
    expect(() =>
      channel.request.parse({ runs: [{ runtimeRunId: 'runtime-run-1', taskId: 'task-1' }] })
    ).not.toThrow();
    expect(() =>
      channel.request.parse({
        runs: [
          { runtimeRunId: 'runtime-run-1', taskId: 'task-1' },
          { runtimeRunId: 'runtime-run-1', taskId: 'task-2' },
        ],
      })
    ).toThrow();
    expect(() =>
      channel.response.parse({
        references: [{ runtimeRunId: 'runtime-run-1', footprint: fileFootprint }],
      })
    ).not.toThrow();
  });

  it('summaryForRun returns outputs, sources, and counts', () => {
    const channel = channelMap.footprints.summaryForRun;
    expect(() => channel.request.parse({ runId: 'runtime-run-1' })).not.toThrow();
    expect(() =>
      channel.response.parse({
        outputs: [fileFootprint],
        sources: [],
        counts: { approvalsAsked: 1, approvalsGranted: 1 },
      })
    ).not.toThrow();
  });

  it('summaryForRun carries the receipt memory lines with their scope', () => {
    const channel = channelMap.footprints.summaryForRun;
    const parsed = channel.response.parse({
      outputs: [],
      sources: [],
      counts: { approvalsAsked: 0, approvalsGranted: 0 },
      memory: [{ id: 'memory-1', scope: 'agent', text: 'my favorite color is teal' }],
    });
    expect(parsed.memory).toEqual([
      { id: 'memory-1', scope: 'agent', text: 'my favorite color is teal' },
    ]);
  });

  it('summaryForRun leaves memory absent when the producer omits it (additive field)', () => {
    const parsed = channelMap.footprints.summaryForRun.response.parse({
      outputs: [],
      sources: [],
      counts: { approvalsAsked: 0, approvalsGranted: 0 },
    });
    expect(parsed.memory).toBeUndefined();
  });

  it('summaryForRun rejects a memory line with an unknown scope', () => {
    expect(() =>
      channelMap.footprints.summaryForRun.response.parse({
        outputs: [],
        sources: [],
        counts: { approvalsAsked: 0, approvalsGranted: 0 },
        memory: [{ id: 'memory-1', scope: 'business', text: 'not a memory scope' }],
      })
    ).toThrow();
  });
});
