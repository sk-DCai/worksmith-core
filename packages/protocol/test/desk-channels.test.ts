import { describe, expect, it } from 'vitest';
import {
  A2A_LIMITS,
  AGENT_ACTIVITY_LIMITS,
  APP_LIMITS,
  agentGroupSchema,
  agentPairKey,
  agentThreadSchema,
  channelMap,
  createPublicError,
  GROUP_LIMITS,
} from '../src/index.js';

const AT = '2026-08-13T09:00:00.000Z';
const ok = <T>(value: T) => ({ ok: true as const, value });

// The row a member-task binding names; `groups.list-tasks` carries it beside the binding.
const memberTask = {
  id: 'task-researcher',
  projectId: null,
  agentId: 'researcher',
  title: 'Scan the inbox',
  outcome: null,
  lifecycle: 'open',
  howStarted: 'user',
  triggerProvenance: null,
  status: 'running',
  worldRunRef: null,
  createdAt: AT,
  updatedAt: AT,
  startedAt: AT,
  completedAt: null,
} as const;

const thread = {
  id: 'thread-1',
  pairKey: 'atlas|researcher',
  agentAId: 'atlas',
  agentBId: 'researcher',
  topic: 'Standup',
  messageCount: 2,
  lastMessageAt: AT,
  createdAt: AT,
};

const message = {
  id: 'message-1',
  threadId: 'thread-1',
  fromAgentId: 'atlas',
  toAgentId: 'researcher',
  body: 'Take the scan — top three, one line each.',
  taskId: 'task-1',
  runId: 'run-1',
  createdAt: AT,
};

const toolkit = {
  slug: 'gmail',
  name: 'Gmail',
  description: 'Mail',
  logoUrl: null,
  toolCount: 10,
  syncedAt: AT,
};

const tool = {
  slug: 'GMAIL_SEND_MESSAGE',
  toolkitSlug: 'gmail',
  name: 'Send message',
  description: 'Send a new email',
  label: 'destructive' as const,
  labelSource: 'classifier' as const,
  syncedAt: AT,
};

const connection = {
  connectionId: 'connection-gmail',
  toolkitSlug: 'gmail',
  accountLabel: 'alex@northwind.co',
  vendorAccountId: 'ca_01hq8f3k2n',
  status: 'connected' as const,
  createdAt: AT,
  updatedAt: AT,
};

const matrix = {
  agentId: 'atlas',
  connectionId: 'connection-gmail',
  toolkitSlug: 'gmail',
  capabilities: { read: 'allow', write: 'ask', send: 'ask', delete: 'block' },
  readOnlyMode: false,
  rows: [
    {
      tool,
      policyMode: 'ask' as const,
      bucketMode: 'deny' as const,
      effectiveMode: 'ask' as const,
    },
  ],
};

const group = {
  id: 'group-1',
  name: 'Standup',
  leadAgentId: 'atlas',
  memberIds: ['atlas', 'researcher'],
  createdAt: AT,
};

const activityEntry = {
  id: 'footprint:footprint-1',
  kind: 'footprint' as const,
  verb: 'read',
  target: '/Users/demo/Standup/source-3.md',
  detail: null,
  status: null,
  reason: null,
  taskId: 'task-1',
  runId: 'run-1',
  occurredAt: AT,
};

describe('desk namespaces', () => {
  it('declares the a2a, apps and groups namespaces as plain invoke channels', () => {
    expect(Object.keys(channelMap.a2a).sort()).toEqual([
      'listMessages',
      'listThreads',
      'readHandedOver',
    ]);
    expect(Object.keys(channelMap.apps).sort()).toEqual([
      'completeConnect',
      'connect',
      'disconnect',
      'getConnectionCards',
      'getToolMatrix',
      'getWorkspacePolicy',
      'grantConnectionAccess',
      'listCatalog',
      'listConnections',
      'setToolPolicy',
      'setWorkspacePolicy',
    ]);
    // `bindTask` / `listTasks` arrived with Wave C2: a room is one task PER
    // MEMBER (the composite `runs → tasks` key is not relaxed), and these are
    // the write and the read that record which task belongs to which member.
    expect(Object.keys(channelMap.groups).sort()).toEqual([
      'addMember',
      'bindTask',
      'create',
      'delete',
      'list',
      'listArchived',
      'listTasks',
      'removeMember',
      'rename',
      'restore',
      'setLead',
    ]);
    for (const namespace of [channelMap.a2a, channelMap.apps, channelMap.groups]) {
      for (const channel of Object.values(namespace)) {
        expect(channel.kind).toBe('invoke');
      }
    }
  });

  it('adds listActivity to the existing agents namespace', () => {
    expect(Object.keys(channelMap.agents).sort()).toEqual([
      'archive',
      'create',
      'deleteTranscript',
      'exportTranscript',
      'get',
      'getTranscriptRetention',
      'list',
      'listActivity',
      'listArchived',
      'onboardingAction',
      'restore',
      'update',
    ]);
  });
});

describe('agents.listActivity', () => {
  const channel = channelMap.agents.listActivity;

  it('defaults the limit and round-trips a page', () => {
    expect(channel.request.parse({ agentId: 'atlas' })).toEqual({
      agentId: 'atlas',
      limit: AGENT_ACTIVITY_LIMITS.defaultLimit,
    });
    expect(() =>
      channel.response.parse(ok({ agentId: 'atlas', entries: [activityEntry] }))
    ).not.toThrow();
  });

  it('rejects unknown keys, a zero limit, and a limit past the page cap', () => {
    expect(() => channel.request.parse({ agentId: 'atlas', extra: true })).toThrow();
    expect(() => channel.request.parse({ agentId: 'atlas', limit: 0 })).toThrow();
    expect(() =>
      channel.request.parse({ agentId: 'atlas', limit: AGENT_ACTIVITY_LIMITS.entries + 1 })
    ).toThrow();
  });

  it('rejects a page longer than one screen of log', () => {
    const many = Array.from({ length: AGENT_ACTIVITY_LIMITS.entries + 1 }, (_unused, index) => ({
      ...activityEntry,
      id: `footprint:${index}`,
    }));
    expect(() => channel.response.parse(ok({ agentId: 'atlas', entries: many }))).toThrow();
  });

  it('carries a held approval as a first-class status', () => {
    expect(() =>
      channel.response.parse(
        ok({
          agentId: 'atlas',
          entries: [
            {
              ...activityEntry,
              id: 'approval:approval-1',
              kind: 'approval',
              verb: 'asked',
              target: 'fs.write',
              detail: 'Save the digest?',
              status: 'held',
            },
          ],
        })
      )
    ).not.toThrow();
  });

  /**
   * D-61. A run used to be able to say only `running` or `ok`, so a SIGKILLed
   * run crossed this channel wearing the same word a completed one does. The
   * three settled outcomes are carried as first-class statuses now, and the
   * reason travels with them — both ends parse this schema, so a reader that
   * still expects the old set fails at the boundary rather than silently.
   */
  it('carries the three ways a run can end badly, and the reason with them', () => {
    const ran = (status: string, reason: string | null) => ({
      ...activityEntry,
      id: `run:run-1`,
      kind: 'run',
      verb: 'ran',
      target: 'Summarize the standup sources',
      detail: '1 step · started by user',
      status,
      reason,
    });
    for (const entry of [
      ran('failed', 'This run ran into a problem and stopped before it finished.'),
      ran('interrupted', null),
      ran('cancelled', null),
      ran('ok', null),
    ]) {
      expect(() =>
        channel.response.parse(ok({ agentId: 'atlas', entries: [entry] }))
      ).not.toThrow();
    }
  });

  it('refuses a status it does not define, and an entry with no reason field', () => {
    expect(() =>
      channel.response.parse(
        ok({ agentId: 'atlas', entries: [{ ...activityEntry, status: 'outcome_unknown' }] })
      )
    ).toThrow();
    const { reason: _dropped, ...withoutReason } = activityEntry;
    expect(() =>
      channel.response.parse(ok({ agentId: 'atlas', entries: [withoutReason] }))
    ).toThrow();
  });
});

describe('a2a channels', () => {
  it('lists threads for one agent or for the whole workspace', () => {
    expect(() => channelMap.a2a.listThreads.request.parse({ agentId: 'atlas' })).not.toThrow();
    expect(() => channelMap.a2a.listThreads.request.parse({ agentId: null })).not.toThrow();
    // The nullable id is how "every pair" is expressed; omission is not.
    expect(() => channelMap.a2a.listThreads.request.parse({})).toThrow();
    expect(() =>
      channelMap.a2a.listThreads.response.parse(ok({ threads: [thread] }))
    ).not.toThrow();
  });

  /**
   * The pending-reply projection (Wave D). It rides beside the pairs rather than
   * on them because it is not a durable column — it is the state of a reply run,
   * re-derived per read — and it is what lets a surface say "now" about an
   * exchange instead of "recently".
   */
  it('carries the pairs that are owed a reply, and claims none when it is silent', () => {
    expect(() =>
      channelMap.a2a.listThreads.response.parse(
        ok({
          threads: [thread],
          pending: [{ threadId: thread.id, agentId: 'researcher', state: 'running' }],
        })
      )
    ).not.toThrow();
    // Absent defaults to "nothing is owed" — the claim-nothing reading — so a
    // producer that has not been taught to project it cannot fail the page.
    const silent = channelMap.a2a.listThreads.response.parse(ok({ threads: [thread] }));
    expect(silent).toMatchObject({ ok: true, value: { pending: [] } });
    // Only the two states the runtime ledger can establish.
    expect(() =>
      channelMap.a2a.listThreads.response.parse(
        ok({
          threads: [thread],
          pending: [{ threadId: thread.id, agentId: 'researcher', state: 'maybe' }],
        })
      )
    ).toThrow();
  });

  it('returns the thread beside its messages so the frame can title itself', () => {
    expect(() =>
      channelMap.a2a.listMessages.response.parse(ok({ thread, messages: [message] }))
    ).not.toThrow();
    expect(
      channelMap.a2a.listMessages.response.parse(ok({ thread, messages: [message] }))
    ).toMatchObject({ ok: true, value: { pending: null } });
    expect(() =>
      channelMap.a2a.listMessages.response.parse(
        ok({
          thread,
          messages: [message],
          pending: { threadId: thread.id, agentId: 'researcher', state: 'suspended' },
        })
      )
    ).not.toThrow();
    expect(() =>
      channelMap.a2a.listMessages.response.parse({
        ok: false,
        error: createPublicError('not_found'),
      })
    ).not.toThrow();
  });

  it('bounds a thread body and a message page', () => {
    const huge = { ...message, body: 'b'.repeat(A2A_LIMITS.bodyCharacters + 1) };
    expect(() =>
      channelMap.a2a.listMessages.response.parse(ok({ thread, messages: [huge] }))
    ).toThrow();
    const many = Array.from({ length: A2A_LIMITS.messagesPerThread + 1 }, (_unused, index) => ({
      ...message,
      id: `message-${index}`,
    }));
    expect(() =>
      channelMap.a2a.listMessages.response.parse(ok({ thread, messages: many }))
    ).toThrow();
  });

  it('rejects a pair key that is not two ids joined by a pipe', () => {
    expect(() => agentThreadSchema.parse({ ...thread, pairKey: 'atlas' })).toThrow();
    expect(() => agentThreadSchema.parse({ ...thread, pairKey: 'atlas|res|earcher' })).toThrow();
  });

  it('sorts a pair the same way from either direction', () => {
    expect(agentPairKey('researcher', 'atlas')).toBe('atlas|researcher');
    expect(agentPairKey('atlas', 'researcher')).toBe(agentPairKey('researcher', 'atlas'));
  });
});

describe('apps channels', () => {
  it('round-trips connections, catalog and matrix', () => {
    expect(() =>
      channelMap.apps.listConnections.response.parse(ok({ connections: [connection] }))
    ).not.toThrow();
    expect(() =>
      channelMap.apps.listCatalog.response.parse(
        ok({ toolkits: [toolkit], tools: [tool], offline: true })
      )
    ).not.toThrow();
    expect(() => channelMap.apps.getToolMatrix.response.parse(ok(matrix))).not.toThrow();
  });

  it('keeps the offline flag mandatory so fixtures can never pass as real', () => {
    expect(() =>
      channelMap.apps.listCatalog.response.parse(ok({ toolkits: [toolkit], tools: [tool] }))
    ).toThrow();
  });

  it('allows a matrix for an agent with no key for the connection', () => {
    expect(() =>
      channelMap.apps.getToolMatrix.response.parse(ok({ ...matrix, capabilities: null }))
    ).not.toThrow();
  });

  it('reports the unbuilt connect arc inside a SUCCESSFUL response', () => {
    for (const channel of [
      channelMap.apps.connect,
      channelMap.apps.completeConnect,
      channelMap.apps.disconnect,
    ]) {
      expect(() =>
        channel.response.parse(ok({ ok: false, code: 'not_implemented' }))
      ).not.toThrow();
      expect(() => channel.response.parse(ok({ ok: false, code: 'made_up' }))).toThrow();
    }
    expect(() =>
      channelMap.apps.connect.response.parse(
        ok({ ok: true, connection, authorizationUrl: 'https://example.test/authorize' })
      )
    ).not.toThrow();
  });

  it('accepts a null policy mode as "inherit the bucket again"', () => {
    const request = {
      agentId: 'atlas',
      connectionId: 'connection-gmail',
      toolSlug: 'GMAIL_SEND_MESSAGE',
      mode: null,
    };
    expect(() => channelMap.apps.setToolPolicy.request.parse(request)).not.toThrow();
    expect(() =>
      channelMap.apps.setToolPolicy.request.parse({ ...request, mode: 'deny' })
    ).not.toThrow();
    expect(() =>
      channelMap.apps.setToolPolicy.request.parse({ ...request, mode: 'block' })
    ).toThrow();
    expect(() => channelMap.apps.setToolPolicy.request.parse({ ...request, extra: 1 })).toThrow();
    expect(() => channelMap.apps.setToolPolicy.response.parse(ok({ matrix }))).not.toThrow();
  });

  it('bounds the catalog arrays', () => {
    const manyTools = Array.from({ length: APP_LIMITS.tools + 1 }, (_unused, index) => ({
      ...tool,
      slug: `GMAIL_TOOL_${index}`,
    }));
    expect(() =>
      channelMap.apps.listCatalog.response.parse(
        ok({ toolkits: [toolkit], tools: manyTools, offline: false })
      )
    ).toThrow();
  });
});

describe('groups channels', () => {
  it('accepts additive preview authors, title fallbacks and older payloads', () => {
    const summary = { ...group, lastLine: 'Question', lastActivityAt: AT };
    for (const lastAuthor of [
      undefined,
      null,
      { kind: 'user', id: 'local-user' },
      { kind: 'agent', id: 'atlas' },
    ]) {
      expect(() =>
        channelMap.groups.list.response.parse(ok({ groups: [{ ...summary, lastAuthor }] }))
      ).not.toThrow();
    }
    for (const lastAuthor of [
      { kind: 'agent', id: '' },
      { kind: 'unknown', id: 'atlas' },
      { kind: 'agent' },
      { kind: 'user', id: 'local-user', name: 'Invented' },
    ]) {
      expect(() =>
        channelMap.groups.list.response.parse(ok({ groups: [{ ...summary, lastAuthor }] }))
      ).toThrow();
    }
  });

  it('round-trips a create and a list', () => {
    expect(() =>
      channelMap.groups.create.request.parse({
        name: 'Standup',
        leadAgentId: 'atlas',
        memberIds: ['researcher'],
      })
    ).not.toThrow();
    expect(() => channelMap.groups.create.response.parse(ok({ group }))).not.toThrow();
    // `list` answers the ROSTER's shape: the room plus the line under its name
    // (C2). Both halves are nullable, and a room nobody has spoken in must be
    // representable — otherwise a fresh workspace could not list its own rooms.
    expect(() =>
      channelMap.groups.list.response.parse(
        ok({ groups: [{ ...group, lastLine: '@Atlas your call.', lastActivityAt: AT }] })
      )
    ).not.toThrow();
    expect(() =>
      channelMap.groups.list.response.parse(
        ok({ groups: [{ ...group, lastLine: null, lastActivityAt: null }] })
      )
    ).not.toThrow();
    // A room without the line is NOT the same shape as a room whose line is
    // null; the field is required so a producer cannot silently omit it.
    expect(() => channelMap.groups.list.response.parse(ok({ groups: [group] }))).toThrow();
  });

  it('round-trips a member-task binding', () => {
    const binding = {
      groupId: 'group-1',
      agentId: 'researcher',
      taskId: 'task-researcher',
      createdAt: AT,
    };
    expect(() =>
      channelMap.groups.bindTask.request.parse({
        groupId: 'group-1',
        agentId: 'researcher',
        taskId: 'task-researcher',
      })
    ).not.toThrow();
    expect(() =>
      channelMap.groups.bindTask.request.parse({ groupId: 'group-1', agentId: 'researcher' })
    ).toThrow();
    expect(() => channelMap.groups.bindTask.response.parse(ok({ binding }))).not.toThrow();
    expect(() => channelMap.groups.listTasks.request.parse({ groupId: 'group-1' })).not.toThrow();
    expect(() =>
      channelMap.groups.listTasks.response.parse(ok({ bindings: [binding], tasks: [memberTask] }))
    ).not.toThrow();
    // The rows travel with the bindings; a bindings-only reply is incomplete.
    expect(() => channelMap.groups.listTasks.response.parse(ok({ bindings: [binding] }))).toThrow();
    // Bound historical bindings independently: former members keep their conversations.
    expect(() =>
      channelMap.groups.listTasks.response.parse(
        ok({
          bindings: Array.from(
            { length: GROUP_LIMITS.taskBindingsPerGroup + 1 },
            (_unused, index) => ({
              ...binding,
              agentId: `agent-${index}`,
            })
          ),
          tasks: [],
        })
      )
    ).toThrow();
    expect(() =>
      channelMap.groups.listTasks.response.parse(
        ok({
          bindings: [binding],
          tasks: Array.from(
            { length: GROUP_LIMITS.taskBindingsPerGroup + 1 },
            (_unused, index) => ({
              ...memberTask,
              id: `task-${index}`,
            })
          ),
        })
      )
    ).toThrow();
  });

  it('refuses a group whose lead is not one of its members', () => {
    expect(() => agentGroupSchema.parse({ ...group, memberIds: ['researcher'] })).toThrow();
  });

  it('refuses a duplicated member and an over-full room', () => {
    expect(() => agentGroupSchema.parse({ ...group, memberIds: ['atlas', 'atlas'] })).toThrow();
    const crowd = Array.from(
      { length: GROUP_LIMITS.membersPerGroup + 1 },
      (_unused, index) => `agent-${index}`
    );
    expect(() =>
      agentGroupSchema.parse({ ...group, leadAgentId: crowd[0], memberIds: crowd })
    ).toThrow();
  });

  it('refuses a multi-line or over-long group name', () => {
    expect(() =>
      channelMap.groups.create.request.parse({
        name: 'Line\nbreak',
        leadAgentId: 'atlas',
        memberIds: [],
      })
    ).toThrow();
    expect(() =>
      channelMap.groups.create.request.parse({
        name: 'n'.repeat(GROUP_LIMITS.nameCharacters + 1),
        leadAgentId: 'atlas',
        memberIds: [],
      })
    ).toThrow();
  });
});
