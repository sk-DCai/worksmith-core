// L5-5: handing a file over with `message_agent`, and reading one with
// `read_handover`. The port does the authority work (the exact version, the
// grant, the retained bytes); these tests pin the model-facing half: what the
// tools accept, what they pass on, what they say back, and the gate metadata
// that makes them classifiable at all.

import { describe, expect, it, vi } from 'vitest';
import { getGatedToolMetadata, hasFilesystemTarget } from '../../tool-metadata.js';
import type {
  HandoverReadPort,
  HandoverReadRequest,
  HandoverReadResult,
} from '../handover-port.js';
import type { AgentMessageDeliveryRequest, AgentMessengerPort } from '../messenger-port.js';
import { buildAgentMessengerTools } from '../messenger-tools.js';
import {
  ARTIFACT_READ_PERMISSION_KEY,
  MESSAGE_AGENT_TOOL_NAME,
  READ_HANDOVER_TOOL_NAME,
} from '../permission-keys.js';

type Executable = {
  execute: (value: unknown, context: unknown) => Promise<Record<string, unknown>>;
  inputSchema: { safeParse: (value: unknown) => { success: boolean } };
};

function tools(answer?: HandoverReadResult) {
  const reads: HandoverReadRequest[] = [];
  const sends: AgentMessageDeliveryRequest[] = [];
  const messenger: AgentMessengerPort = {
    deliver: async (request) => {
      sends.push(request);
      return { delivered: true, threadId: 'thread-1', recipientName: 'Ops', replyExpected: true };
    },
  };
  const handover: HandoverReadPort = {
    read: async (request) => {
      reads.push(request);
      return answer ?? { kind: 'refused', reason: 'not_granted' };
    },
  };
  const built = buildAgentMessengerTools({
    messenger,
    sender: {
      agentId: 'agent-atlas',
      deliveryScope: () => 'runtime-1',
      observedContent: (path) => (path === '/work/price-list.xlsx' ? 'hash-written' : undefined),
    },
    handover,
  });
  return {
    built,
    reads,
    sends,
    read: built[READ_HANDOVER_TOOL_NAME] as unknown as Executable,
    send: built[MESSAGE_AGENT_TOOL_NAME] as unknown as Executable,
  };
}

describe('read_handover', () => {
  it('is registered only when a handover reader is wired', () => {
    expect(Object.keys(tools().built).sort()).toEqual([
      MESSAGE_AGENT_TOOL_NAME,
      READ_HANDOVER_TOOL_NAME,
    ]);
    const without = buildAgentMessengerTools({
      messenger: {
        deliver: async () => ({ delivered: false, refusal: 'delivery_failed', threadId: null }),
      },
      sender: { agentId: 'agent-atlas' },
    });
    expect(Object.keys(without)).toEqual([MESSAGE_AGENT_TOOL_NAME]);
  });

  it('is gated under the shared artifact.read key, as a capability target, never a path', () => {
    const metadata = getGatedToolMetadata(tools().built[READ_HANDOVER_TOOL_NAME]);
    expect(metadata?.permissionKey).toBe(ARTIFACT_READ_PERMISSION_KEY);
    expect(ARTIFACT_READ_PERMISSION_KEY).toBe('artifact.read');
    expect(metadata?.targetKind).toBe('capability');
    expect(metadata?.riskProfile).toBe('low');
    expect(hasFilesystemTarget(tools().built[READ_HANDOVER_TOOL_NAME])).toBe(false);
    const summary = metadata?.summarize({ artifactId: 'artifact-1', version: 2 });
    expect(summary?.target).toBe('artifact:artifact-1@2');
    expect(summary?.redactedArgs).toEqual({ artifactId: 'artifact-1', version: 2 });
  });

  it('asks the port for exactly the version the model named and returns its text', async () => {
    const harness = tools({
      kind: 'text',
      name: 'price-list.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      text: 'Sheet "Prices"\nStem | Price\nRose | 1.50',
      truncated: false,
    });
    const result = await harness.read.execute(
      { artifactId: 'artifact-1', version: 2 },
      { toolCallId: 'call-1' }
    );
    expect(harness.reads).toEqual([{ artifactId: 'artifact-1', version: 2 }]);
    expect(result).toMatchObject({
      ok: true,
      name: 'price-list.xlsx',
      version: 2,
      content: 'Sheet "Prices"\nStem | Price\nRose | 1.50',
      truncated: false,
    });
  });

  it('passes a folder member through, and says plainly what it cannot open', async () => {
    const harness = tools({ kind: 'refused', reason: 'folder_member_unsupported' });
    const result = await harness.read.execute(
      { artifactId: 'artifact-1', version: 1, member: 'index.html' },
      { toolCallId: 'call-1' }
    );
    expect(harness.reads).toEqual([{ artifactId: 'artifact-1', version: 1, member: 'index.html' }]);
    expect(result).toMatchObject({ ok: false, reason: 'folder_member_unsupported' });
    expect(String(result.note)).toContain('folder');
  });

  it.each([
    ['not_granted', 'was not handed to you'],
    ['not_found', 'does not exist'],
    ['unavailable', 'no longer'],
  ] as const)('refuses %s with a sentence the model can act on', async (reason, words) => {
    const result = await tools({ kind: 'refused', reason }).read.execute(
      { artifactId: 'artifact-9', version: 3 },
      { toolCallId: 'call-1' }
    );
    expect(result).toMatchObject({ ok: false, reason });
    expect(String(result.note)).toContain(words);
  });

  it('describes a file it cannot turn into text instead of pretending to read it', async () => {
    const result = await tools({
      kind: 'binary',
      name: 'logo.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
    }).read.execute({ artifactId: 'artifact-1', version: 1 }, { toolCallId: 'call-1' });
    expect(result).toMatchObject({
      ok: true,
      name: 'logo.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
    });
    expect(result).not.toHaveProperty('content');
  });

  it('accepts only a well-formed version reference', () => {
    const schema = tools().read.inputSchema;
    expect(schema.safeParse({ artifactId: 'artifact-1', version: 1 }).success).toBe(true);
    expect(schema.safeParse({ artifactId: 'artifact-1', version: 0 }).success).toBe(false);
    expect(schema.safeParse({ artifactId: '', version: 1 }).success).toBe(false);
    expect(schema.safeParse({ artifactId: 'artifact-1', version: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ artifactId: 'artifact-1', version: 1, extra: true }).success).toBe(
      false
    );
  });
});

describe('message_agent hands files over', () => {
  it('passes attachments by path or by version through to the delivery', async () => {
    const harness = tools();
    await harness.send.execute(
      {
        toAgent: 'Ops',
        message: 'price list attached',
        attachments: [{ path: '/work/price-list.xlsx' }, { artifactId: 'artifact-1', version: 2 }],
      },
      { toolCallId: 'call-1' }
    );
    // The expected bytes come from this run's own file receipts, never from
    // the model: a path the run never wrote or read carries null.
    expect(harness.sends[0]?.attachments).toEqual([
      { path: '/work/price-list.xlsx', expectedContentHash: 'hash-written' },
      { artifactId: 'artifact-1', version: 2 },
    ]);
  });

  it('carries null when this run holds no receipt for the path', async () => {
    const harness = tools();
    await harness.send.execute(
      { toAgent: 'Ops', message: 'm', attachments: [{ path: '/work/other.csv' }] },
      { toolCallId: 'call-1' }
    );
    expect(harness.sends[0]?.attachments).toEqual([
      { path: '/work/other.csv', expectedContentHash: null },
    ]);
  });

  it('sends no attachments field on a plain message', async () => {
    const harness = tools();
    await harness.send.execute({ toAgent: 'Ops', message: 'hi' }, { toolCallId: 'call-1' });
    expect(harness.sends[0]).not.toHaveProperty('attachments');
  });

  it('bounds and shapes the attachment list', () => {
    const schema = tools().send.inputSchema;
    const one = { path: '/work/a.csv' };
    expect(schema.safeParse({ toAgent: 'Ops', message: 'm', attachments: [one] }).success).toBe(
      true
    );
    expect(
      schema.safeParse({ toAgent: 'Ops', message: 'm', attachments: Array(9).fill(one) }).success
    ).toBe(false);
    expect(
      schema.safeParse({ toAgent: 'Ops', message: 'm', attachments: [{ path: 'relative.csv' }] })
        .success
    ).toBe(false);
    expect(
      schema.safeParse({
        toAgent: 'Ops',
        message: 'm',
        attachments: [{ path: '/work/a.csv', artifactId: 'artifact-1', version: 1 }],
      }).success
    ).toBe(false);
  });

  it('tells the model to ask the person when a file is not its own to hand over', async () => {
    const messenger: AgentMessengerPort = {
      deliver: async () => ({
        delivered: false,
        refusal: 'attachment_unavailable',
        threadId: null,
        reason: 'report.pdf was not made by this agent',
      }),
    };
    const send = buildAgentMessengerTools({
      messenger,
      sender: { agentId: 'agent-atlas', deliveryScope: () => 'runtime-1' },
    })[MESSAGE_AGENT_TOOL_NAME] as unknown as Executable;
    const result = await send.execute(
      { toAgent: 'Ops', message: 'm', attachments: [{ path: '/work/report.pdf' }] },
      { toolCallId: 'call-1' }
    );
    expect(result).toMatchObject({
      ok: false,
      refusal: 'attachment_unavailable',
      reason: 'report.pdf was not made by this agent',
    });
    expect(String(result.note)).toContain('ask the user');
  });
});

describe('the messaging tool set survives a restart unchanged', () => {
  it('fingerprints identically in a fresh process, so an approval resumed after a restart runs', async () => {
    // A resumed turn re-builds its tools and refuses to continue if their
    // fingerprint moved. A `.refine` on the attachment path made the schema
    // opaque, which minted a per-process identity: the L5 gate's approved write
    // failed after the relaunch. Fresh module graphs stand in for the restart.
    const fingerprintInFreshProcess = async () => {
      vi.resetModules();
      const { fingerprintTools } = await import('../../../turn-loop/turn-checkpoint.js');
      const messaging = await import('../messenger-tools.js');
      return fingerprintTools(
        messaging.buildAgentMessengerTools({
          messenger: {
            deliver: async () => ({ delivered: false, refusal: 'unknown_agent', threadId: null }),
          },
          sender: { agentId: 'agent-atlas', deliveryScope: () => 'runtime-1' },
          handover: { read: async () => ({ kind: 'refused', reason: 'not_granted' }) },
        })
      );
    };

    expect(await fingerprintInFreshProcess()).toBe(await fingerprintInFreshProcess());
  });
});
