import { describe, expect, it } from 'vitest';
import {
  agentKeySchema,
  agentSchema,
  artifactRefSchema,
  connectionSchema,
  DEFAULT_AGENT_ID,
  folderGrantSchema,
  footprintDiffstatSchema,
  footprintSchema,
  legacyScheduleDefSchema,
  legacyTaskSchema,
  PROVIDER_REGISTRY,
  providerRegistrySchema,
  providerSchema,
  rulesetSchema,
  runSchema,
  scheduleDefSchema,
  scheduleShapeIssue,
  taskSchema,
  triggerDefSchema,
  triggerRateCapSchema,
} from '../src/index.js';
import { providerRegistryFixture } from './fixtures/provider-registry.js';

const timestamp = '2026-07-18T12:00:00.000Z';
const laterTimestamp = '2026-07-18T12:01:00.000Z';

const canonicalTask = {
  id: 'task-canonical',
  projectId: null,
  agentId: DEFAULT_AGENT_ID,
  title: 'Canonical task',
  outcome: null,
  lifecycle: 'open',
  howStarted: 'user',
  triggerProvenance: null,
  status: 'running',
  worldRunRef: 'world-run-canonical',
  createdAt: timestamp,
  updatedAt: timestamp,
  startedAt: timestamp,
  completedAt: null,
} as const;

describe('Phase 2 task and run schemas', () => {
  it('migrates legacy task inputs into canonical agent-attributed records', () => {
    const task = legacyTaskSchema.parse({
      id: 'task-1',
      projectId: null,
      title: 'Prepare quarterly report',
      status: 'running',
      worldRunRef: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: timestamp,
      completedAt: null,
    });

    expect(task).toMatchObject({
      agentId: DEFAULT_AGENT_ID,
      lifecycle: 'open',
      howStarted: 'user',
      triggerProvenance: null,
    });
    expect(
      taskSchema.safeParse({
        id: 'task-invalid',
        projectId: null,
        title: 'Missing canonical invariants',
        status: 'running',
        worldRunRef: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        startedAt: timestamp,
        completedAt: null,
      }).success
    ).toBe(false);
  });

  it.each([
    ['completed', 'delivered'],
    ['failed', 'abandoned'],
    ['canceled', 'abandoned'],
  ] as const)('maps legacy terminal status %s to lifecycle %s', (status, lifecycle) => {
    const task = legacyTaskSchema.parse({
      id: `task-${status}`,
      projectId: null,
      title: `Legacy ${status} task`,
      status,
      worldRunRef: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: timestamp,
      completedAt: status === 'completed' ? timestamp : null,
    });

    expect(task.lifecycle).toBe(lifecycle);
  });

  it('accepts promoted and autonomously-started task provenance', () => {
    const task = taskSchema.parse({
      id: 'task-2',
      projectId: 'project-1',
      sessionId: 'session-1',
      agentId: 'agent-finance',
      title: 'Reconcile payment',
      outcome: 'Reconciled payment ledger',
      lifecycle: 'delivered',
      howStarted: 'event',
      triggerProvenance: 'Started by: Stripe -> payment received',
      status: 'completed',
      worldRunRef: 'world-run-1',
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: timestamp,
      completedAt: timestamp,
    });

    expect(task.lifecycle).toBe('delivered');
    expect(task.howStarted).toBe('event');
  });

  it('requires provenance for autonomous tasks and permits null only for user starts', () => {
    const autonomousTask = {
      ...canonicalTask,
      id: 'task-autonomous',
      howStarted: 'event',
    } as const;

    expect(taskSchema.safeParse(autonomousTask).success).toBe(false);
    expect(taskSchema.safeParse({ ...autonomousTask, howStarted: 'schedule' }).success).toBe(false);
    expect(taskSchema.safeParse({ ...autonomousTask, howStarted: 'user' }).success).toBe(true);
  });

  it('requires canonical task callers to provide an explicit outcome', () => {
    const { outcome: _outcome, ...taskWithoutOutcome } = canonicalTask;

    expect(taskSchema.safeParse(taskWithoutOutcome).success).toBe(false);
    expect(legacyTaskSchema.parse(taskWithoutOutcome).outcome).toBeNull();
  });

  it.each([
    ['completed', 'open', timestamp],
    ['failed', 'accepted', null],
    ['running', 'abandoned', null],
  ] as const)('rejects contradictory task status %s and lifecycle %s', (status, lifecycle, completedAt) => {
    expect(taskSchema.safeParse({ ...canonicalTask, status, lifecycle, completedAt }).success).toBe(
      false
    );
  });

  /**
   * F-08: the entity carried no worked-time field at all, so the transcript had
   * no honest number to render and recomputed a wall clock of its own. The
   * field is MILLISECONDS — the unit `runs.worked_ms` is stored in — and null
   * means "nothing recorded", never zero.
   */
  it('carries recorded worked time in milliseconds, and defaults it to nothing', () => {
    expect(taskSchema.parse(canonicalTask).workedMs).toBeNull();
    expect(taskSchema.parse({ ...canonicalTask, workedMs: 7_546 }).workedMs).toBe(7_546);
    expect(taskSchema.parse({ ...canonicalTask, workedMs: null }).workedMs).toBeNull();
    expect(taskSchema.safeParse({ ...canonicalTask, workedMs: -1 }).success).toBe(false);
    expect(taskSchema.safeParse({ ...canonicalTask, workedMs: 7.5 }).success).toBe(false);
    expect(legacyTaskSchema.parse(canonicalTask).workedMs).toBeNull();
  });

  it('accepts absent legacy closing notes and bounds new notes', () => {
    expect(taskSchema.parse(canonicalTask).closingNote).toBeUndefined();
    expect(legacyTaskSchema.parse(canonicalTask).closingNote).toBeUndefined();
    expect(taskSchema.parse({ ...canonicalTask, closingNote: null }).closingNote).toBeNull();
    expect(
      taskSchema.parse({ ...canonicalTask, closingNote: 'Finished the report.' }).closingNote
    ).toBe('Finished the report.');
    expect(taskSchema.safeParse({ ...canonicalTask, closingNote: 'x'.repeat(1_501) }).success).toBe(
      false
    );
  });

  it('enforces task terminal timestamps', () => {
    expect(
      taskSchema.safeParse({
        ...canonicalTask,
        status: 'completed',
        lifecycle: 'delivered',
        completedAt: null,
      }).success
    ).toBe(false);
    expect(taskSchema.safeParse({ ...canonicalTask, completedAt: timestamp }).success).toBe(false);
  });

  it('rejects task completion timestamps before their start timestamps', () => {
    expect(
      taskSchema.safeParse({
        ...canonicalTask,
        status: 'completed',
        lifecycle: 'delivered',
        startedAt: laterTimestamp,
        completedAt: '2026-07-18T12:00:30.000Z',
      }).success
    ).toBe(false);
  });

  it('validates run accounting and rejects negative counters', () => {
    const input = {
      id: 'run-1',
      taskId: 'task-1',
      agentId: 'agent-finance',
      agentSnapshotRef: 'agent-finance@2026-07-18T12:00:00.000Z',
      startedAt: timestamp,
      endedAt: null,
      workedMs: 3_500,
      stepCount: 2,
      howStarted: 'schedule',
      triggerProvenance: 'Started by: Weekday briefing',
      modelId: 'anthropic/claude-sonnet',
      costEstimateCents: 1.25,
    };

    expect(runSchema.parse(input)).toEqual(input);
    for (const field of ['workedMs', 'stepCount'] as const) {
      expect(runSchema.safeParse({ ...input, [field]: Number.MAX_SAFE_INTEGER }).success).toBe(
        true
      );
      expect(runSchema.safeParse({ ...input, [field]: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(
        false
      );
    }
    expect(runSchema.safeParse({ ...input, costEstimateCents: 0.000_123 }).success).toBe(true);
    expect(
      runSchema.safeParse({ ...input, costEstimateCents: 3_000_000_000.000_000_5 }).success
    ).toBe(false);
    expect(runSchema.safeParse({ ...input, workedMs: -1 }).success).toBe(false);
    expect(runSchema.safeParse({ ...input, stepCount: 1.5 }).success).toBe(false);
    expect(runSchema.safeParse({ ...input, costEstimateCents: 0.000_000_1 }).success).toBe(false);
    expect(runSchema.safeParse({ ...input, costEstimateCents: Number.MAX_VALUE }).success).toBe(
      false
    );
    expect(
      runSchema.safeParse({ ...input, costEstimateCents: Number.POSITIVE_INFINITY }).success
    ).toBe(false);
    expect(
      runSchema.safeParse({ ...input, startedAt: laterTimestamp, endedAt: timestamp }).success
    ).toBe(false);
    expect(runSchema.safeParse({ ...input, endedAt: timestamp }).success).toBe(true);
    expect(runSchema.safeParse({ ...input, triggerProvenance: null }).success).toBe(false);
    expect(
      runSchema.safeParse({ ...input, howStarted: 'event', triggerProvenance: null }).success
    ).toBe(false);
    expect(
      runSchema.safeParse({ ...input, howStarted: 'user', triggerProvenance: null }).success
    ).toBe(true);
  });
});

describe('Phase 2 agent, keyring, and permission schemas', () => {
  it('validates an agent job card', () => {
    const agent = agentSchema.parse({
      id: DEFAULT_AGENT_ID,
      name: 'Assistant',
      avatarGlyph: 'A',
      accentColor: '#d97757',
      description: 'A capable general-purpose assistant',
      persona: 'Be practical, direct, and careful with user data.',
      defaultProviderId: 'anthropic',
      defaultModelId: 'anthropic/claude-sonnet',
      defaultEffort: 'high',
      approvalPosture: 'ask-before-changes',
      paused: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    expect(agent.id).toBe('assistant');
  });

  it('stores only an app-generated opaque secret handle for a connection', () => {
    const connection = connectionSchema.parse({
      id: 'connection-1',
      providerId: 'google',
      accountLabel: 'Work Google',
      vendorAccountId: 'ca_01hq8f3k2n',
      status: 'connected',
      secretRef: 'keychain:connection:018f47a8-7b6e-7c35-9a2d-6f8e4c1b0d93',
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    expect(connection.secretRef).toBe('keychain:connection:018f47a8-7b6e-7c35-9a2d-6f8e4c1b0d93');
    expect(
      connectionSchema.safeParse({
        ...connection,
        secretRef: 'safe-storage:connection:018f47a8-7b6e-7c35-9a2d-6f8e4c1b0d93',
      }).success
    ).toBe(true);
    expect(
      connectionSchema.safeParse({
        ...connection,
        apiKey: 'must-not-cross-the-protocol',
      }).success
    ).toBe(false);
  });

  /**
   * F8: the vendor's account id is what says WHICH mailbox a connection reaches
   * once a toolkit can hold two. `''` is the pre-F8 row that never recorded one
   * and must keep crossing the wire; everything past the cap or carrying a
   * control character is refused rather than trimmed, because a trimmed id names
   * a different account.
   */
  it('carries the vendor account id, empty included, and refuses an unusable one', () => {
    const base = {
      id: 'connection-1',
      providerId: 'gmail',
      accountLabel: 'Work Gmail',
      status: 'connected',
      secretRef: 'keychain:connection:018f47a8-7b6e-7c35-9a2d-6f8e4c1b0d93',
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    expect(connectionSchema.parse({ ...base, vendorAccountId: '' }).vendorAccountId).toBe('');
    expect(connectionSchema.safeParse({ ...base, vendorAccountId: 'a'.repeat(128) }).success).toBe(
      true
    );
    expect(connectionSchema.safeParse({ ...base, vendorAccountId: 'a'.repeat(129) }).success).toBe(
      false
    );
    // A second id smuggled in behind a newline: the shape that would let one
    // stored string read as a different account wherever it is spliced or logged.
    expect(connectionSchema.safeParse({ ...base, vendorAccountId: 'ca_1\nca_2' }).success).toBe(
      false
    );
  });

  it.each(
    PROVIDER_REGISTRY.map(
      ({ id, keyPrefix, minKeyLength }) =>
        [
          id,
          `keychain:${keyPrefix}${'a'.repeat(Math.max(minKeyLength - keyPrefix.length, 32))}`,
        ] as const
    )
  )('rejects %s credential material disguised as a secret reference', (_providerId, secretRef) => {
    expect(
      connectionSchema.safeParse({
        id: 'connection-credential',
        providerId: 'provider',
        accountLabel: 'Credential boundary test',
        vendorAccountId: 'ca_01hq8f3k2n',
        status: 'connected',
        secretRef,
        createdAt: timestamp,
        updatedAt: timestamp,
      }).success
    ).toBe(false);
  });

  it.each([
    'keychain:xai-abcdefghijklmnopqrstuvwxyz0123456789',
    'safe-storage:gsk_abcdefghijklmnopqrstuvwxyz0123456789',
    'keychain:pio_sk_abcdefghijklmnopqrstuvwxyz',
    'keychain:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_',
  ])('rejects arbitrary high-entropy payload %s', (secretRef) => {
    expect(
      connectionSchema.safeParse({
        id: 'connection-high-entropy',
        providerId: 'provider',
        accountLabel: 'Credential boundary test',
        vendorAccountId: 'ca_01hq8f3k2n',
        status: 'connected',
        secretRef,
        createdAt: timestamp,
        updatedAt: timestamp,
      }).success
    ).toBe(false);
  });

  it('scopes connection capabilities per agent and enforces read-only mode', () => {
    const grant = agentKeySchema.parse({
      id: 'agent-key-1',
      agentId: 'agent-finance',
      connectionId: 'connection-1',
      capabilities: {
        read: 'allow',
        write: 'block',
        send: 'block',
        delete: 'block',
      },
      readOnlyMode: true,
      grantedAt: timestamp,
      updatedAt: timestamp,
    });

    expect(grant.capabilities.delete).toBe('block');
    expect(grant.readOnlyMode).toBe(true);
    expect(
      agentKeySchema.safeParse({
        ...grant,
        capabilities: { ...grant.capabilities, write: 'allow' },
      }).success
    ).toBe(false);
  });

  it('represents machine folder grants without a delete permission', () => {
    const grant = folderGrantSchema.parse({
      id: 'folder-grant-1',
      agentId: DEFAULT_AGENT_ID,
      path: '/Users/example/Design',
      read: true,
      write: true,
      grantedAt: timestamp,
    });

    expect(grant).not.toHaveProperty('delete');
  });

  it('keeps ordered permission layers separate from hardline denies', () => {
    const ruleset = rulesetSchema.parse({
      id: 'ruleset-1',
      agentId: DEFAULT_AGENT_ID,
      layers: [
        {
          layer: 'defaults',
          rules: [{ permission: 'filesystem.read', pattern: '**', action: 'allow' }],
        },
        {
          layer: 'session',
          rules: [{ permission: 'filesystem.write', pattern: 'outputs/**', action: 'ask' }],
        },
      ],
      hardlineBlocklist: [{ permission: 'shell.execute', pattern: 'rm -rf /', action: 'deny' }],
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    expect(ruleset.layers.map(({ layer }) => layer)).toEqual(['defaults', 'session']);
    expect(ruleset.hardlineBlocklist[0]?.action).toBe('deny');
    expect(
      rulesetSchema.safeParse({
        ...ruleset,
        layers: [...ruleset.layers].reverse(),
      }).success
    ).toBe(false);
    expect(
      rulesetSchema.safeParse({
        ...ruleset,
        layers: [...ruleset.layers, ruleset.layers[0]],
      }).success
    ).toBe(false);
    expect(
      rulesetSchema.safeParse({
        ...ruleset,
        hardlineBlocklist: [{ permission: 'shell.execute', pattern: 'rm -rf /', action: 'allow' }],
      }).success
    ).toBe(false);
  });
});

describe('Phase 2 footprints and triggers', () => {
  it('records reads independently from writes with complete provenance', () => {
    const footprint = footprintSchema.parse({
      id: 'footprint-1',
      taskId: 'task-1',
      runId: 'run-1',
      agentId: DEFAULT_AGENT_ID,
      connectionId: null,
      scope: 'file',
      classification: 'read',
      target: '/workspace/input.csv',
      diffstat: null,
      approvalsAsked: 0,
      approvalsGranted: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    expect(footprint.classification).toBe('read');
    expect(footprint.diffstat).toBeNull();
  });

  it('records file write diffstats and app send provenance', () => {
    const fileFootprint = footprintSchema.parse({
      id: 'footprint-2',
      taskId: 'task-1',
      runId: 'run-1',
      agentId: 'agent-finance',
      connectionId: null,
      scope: 'file',
      classification: 'edited',
      target: '/workspace/operating-plan.csv',
      diffstat: { adds: 12, dels: 3 },
      approvalsAsked: 1,
      approvalsGranted: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const appFootprints = ['read', 'drafted', 'sent'].map((classification, index) =>
      footprintSchema.parse({
        id: `footprint-app-${index}`,
        taskId: 'task-1',
        runId: 'run-1',
        agentId: 'agent-finance',
        connectionId: 'connection-1',
        scope: 'app',
        classification,
        target: 'Gmail: quarterly report',
        diffstat: null,
        approvalsAsked: 1,
        approvalsGranted: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    );

    expect(fileFootprint.diffstat).toEqual({ adds: 12, dels: 3 });
    expect(appFootprints.map(({ classification }) => classification)).toEqual([
      'read',
      'drafted',
      'sent',
    ]);
  });

  it('rejects contradictory or inapplicable footprint audit rows', () => {
    const appFootprint = {
      id: 'footprint-invalid',
      taskId: 'task-1',
      runId: 'run-1',
      agentId: 'agent-finance',
      connectionId: 'connection-1',
      scope: 'app',
      classification: 'drafted',
      target: 'Gmail: quarterly report',
      diffstat: null,
      approvalsAsked: 1,
      approvalsGranted: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    expect(footprintSchema.safeParse({ ...appFootprint, connectionId: null }).success).toBe(false);
    expect(footprintSchema.safeParse({ ...appFootprint, approvalsAsked: 0 }).success).toBe(false);
    expect(
      footprintSchema.safeParse({ ...appFootprint, diffstat: { adds: 1, dels: 0 } }).success
    ).toBe(false);
    expect(
      footprintSchema.safeParse({
        ...appFootprint,
        connectionId: null,
        scope: 'file',
        classification: 'read',
        diffstat: { adds: 1, dels: 0 },
      }).success
    ).toBe(false);
  });

  it('accepts only nonnegative safe integers for footprint accounting', () => {
    for (const field of ['adds', 'dels'] as const) {
      const maximumDiffstat = { adds: 0, dels: 0, [field]: Number.MAX_SAFE_INTEGER };

      expect(footprintDiffstatSchema.safeParse(maximumDiffstat).success).toBe(true);
      expect(
        footprintDiffstatSchema.safeParse({
          ...maximumDiffstat,
          [field]: Number.MAX_SAFE_INTEGER + 1,
        }).success
      ).toBe(false);
    }

    const maximumApprovals = {
      id: 'footprint-safe-integer-boundary',
      taskId: 'task-1',
      runId: 'run-1',
      agentId: 'agent-finance',
      connectionId: 'connection-1',
      scope: 'app',
      classification: 'sent',
      target: 'Gmail: quarterly report',
      diffstat: null,
      approvalsAsked: Number.MAX_SAFE_INTEGER,
      approvalsGranted: Number.MAX_SAFE_INTEGER,
      createdAt: timestamp,
      updatedAt: timestamp,
    } as const;

    expect(footprintSchema.safeParse(maximumApprovals).success).toBe(true);
    for (const field of ['approvalsAsked', 'approvalsGranted'] as const) {
      const overflowResult = footprintSchema.safeParse({
        ...maximumApprovals,
        approvalsAsked: Number.MAX_SAFE_INTEGER + 1,
        [field]: Number.MAX_SAFE_INTEGER + 1,
      });

      expect(overflowResult.success).toBe(false);
      if (!overflowResult.success) {
        expect(overflowResult.error.issues.some((issue) => issue.path[0] === field)).toBe(true);
      }
    }
  });

  it('accepts only positive safe integers for trigger rate caps', () => {
    const maximumRateCap = {
      maxRuns: Number.MAX_SAFE_INTEGER,
      windowMs: Number.MAX_SAFE_INTEGER,
    } as const;

    expect(triggerRateCapSchema.parse(maximumRateCap)).toEqual(maximumRateCap);
    for (const field of ['maxRuns', 'windowMs'] as const) {
      expect(
        triggerRateCapSchema.safeParse({
          ...maximumRateCap,
          [field]: Number.MAX_SAFE_INTEGER + 1,
        }).success
      ).toBe(false);
    }
  });

  it('extends schedules with agent, batching, mode, rate cap, and provenance', () => {
    const schedule = scheduleDefSchema.parse({
      id: 'schedule-1',
      projectId: null,
      agentId: 'agent-finance',
      title: 'Process payments',
      cron: '*/5 * * * *',
      prompt: 'Process queued payment events',
      enabled: true,
      executionMode: 'continuing',
      batchEvents: true,
      rateCap: { maxRuns: 12, windowMs: 60_000 },
      triggerProvenance: 'Started by: Weekday payment processor',
      createdAt: timestamp,
      nextRunAt: null,
      lastRunAt: null,
    });

    expect(schedule.executionMode).toBe('continuing');
    expect(schedule.rateCap?.maxRuns).toBe(12);
  });

  it('rejects invalid five-field cron expressions', () => {
    const schedule = {
      id: 'schedule-cron',
      projectId: null,
      agentId: DEFAULT_AGENT_ID,
      title: 'Cron validation',
      cron: '0 8 * * 1',
      prompt: 'Validate the schedule',
      enabled: true,
      executionMode: 'standalone',
      batchEvents: true,
      rateCap: null,
      triggerProvenance: 'Started by: Cron validation',
      createdAt: timestamp,
      nextRunAt: null,
      lastRunAt: null,
    } as const;

    expect(scheduleDefSchema.safeParse({ ...schedule, cron: 'not a cron' }).success).toBe(false);
    expect(scheduleDefSchema.safeParse({ ...schedule, cron: '60 8 * * 1' }).success).toBe(false);
    expect(scheduleDefSchema.safeParse({ ...schedule, cron: '0 24 * * 1' }).success).toBe(false);
  });

  it('says a routine either repeats or happens once, never both and never neither', () => {
    // The rule the `schedules` table's own CHECK enforces, spelled once for
    // every writer: the store, the create request and the edit request. It is a
    // function rather than a `.refine` because refining the request schemas
    // wraps them in a `ZodEffects` the IPC channel map cannot serialize.
    expect(scheduleShapeIssue({ cron: '0 9 * * *', runAt: null })).toBeNull();
    expect(scheduleShapeIssue({ runAt: '2026-09-04T14:45:00.000Z', cron: null })).toBeNull();
    expect(scheduleShapeIssue({ cron: '0 9 * * *', runAt: '2026-09-04T14:45:00.000Z' })).toMatch(
      /not both/iu
    );
    expect(scheduleShapeIssue({ cron: null, runAt: null })).toMatch(/either/iu);
    expect(scheduleShapeIssue({})).toMatch(/either/iu);
  });

  it('migrates legacy schedules into canonical attributed records', () => {
    const schedule = legacyScheduleDefSchema.parse({
      id: 'schedule-legacy',
      projectId: null,
      title: 'Weekly report',
      cron: '0 8 * * 1',
      prompt: 'Prepare the weekly report',
      enabled: true,
      createdAt: timestamp,
      nextRunAt: null,
      lastRunAt: null,
    });

    expect(schedule).toMatchObject({
      agentId: DEFAULT_AGENT_ID,
      executionMode: 'standalone',
      batchEvents: true,
      rateCap: null,
      triggerProvenance: 'Started by: Weekly report',
    });
    expect(
      scheduleDefSchema.safeParse({
        id: 'schedule-invalid',
        projectId: null,
        title: 'Missing canonical invariants',
        cron: '0 8 * * 1',
        prompt: 'Prepare a report',
        enabled: true,
        createdAt: timestamp,
        nextRunAt: null,
        lastRunAt: null,
      }).success
    ).toBe(false);
  });

  it('models schedule and event triggers as a discriminated union', () => {
    const eventTrigger = triggerDefSchema.parse({
      id: 'trigger-1',
      kind: 'event',
      agentId: 'agent-finance',
      projectId: null,
      connectionId: 'connection-1',
      eventName: 'payment.received',
      title: 'Process received payments',
      executionMode: 'continuing',
      batchEvents: true,
      rateCap: { maxRuns: 12, windowMs: 60_000 },
      triggerProvenance: 'Started by: Stripe -> payment received',
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    expect(eventTrigger.kind).toBe('event');
  });
});

describe('shared safe-integer accounting boundaries', () => {
  it('accepts the maximum safe artifact byte size and rejects overflow', () => {
    const artifact = {
      id: 'artifact-safe-integer-boundary',
      taskId: 'task-1',
      path: '/workspace/output.bin',
      name: 'output.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: Number.MAX_SAFE_INTEGER,
      contentHash: 'sha256:artifact-safe-integer-boundary',
      createdAt: timestamp,
    } as const;

    expect(artifactRefSchema.safeParse(artifact).success).toBe(true);
    expect(
      artifactRefSchema.safeParse({ ...artifact, sizeBytes: Number.MAX_SAFE_INTEGER + 1 }).success
    ).toBe(false);
  });

  it('accepts the maximum safe provider key length and rejects overflow', () => {
    const provider = {
      id: 'safe-integer-provider',
      displayName: 'Safe Integer Provider',
      aliases: [],
      openRouterPrefixes: [],
      requiresApiKey: true,
      localOnly: false,
      color: '#123abc',
      keyPrefix: 'key-',
      minKeyLength: Number.MAX_SAFE_INTEGER,
      keyPlaceholder: 'key-...',
    } as const;

    expect(providerSchema.safeParse(provider).success).toBe(true);
    expect(
      providerSchema.safeParse({ ...provider, minKeyLength: Number.MAX_SAFE_INTEGER + 1 }).success
    ).toBe(false);
  });
});

describe('provider registry', () => {
  // 31 from the Manifest revision, plus the ChatGPT-subscription seat (D-52).
  it('matches the canonical 32-provider registry', () => {
    expect(providerRegistrySchema.parse(PROVIDER_REGISTRY)).toStrictEqual(PROVIDER_REGISTRY);
    expect(PROVIDER_REGISTRY).toStrictEqual(providerRegistryFixture);
  });

  it('retains provider attribution, input hints, tile-only metadata, and unique aliases', () => {
    expect(PROVIDER_REGISTRY.find(({ id }) => id === 'gemini')).toMatchObject({
      aliases: ['google'],
      openRouterPrefixes: ['google'],
      keyPlaceholder: 'API key',
    });
    expect(PROVIDER_REGISTRY.find(({ id }) => id === 'llamacpp')).toMatchObject({
      localOnly: true,
      tileOnly: true,
    });
    expect(
      providerRegistrySchema.safeParse([PROVIDER_REGISTRY[0], PROVIDER_REGISTRY[0]]).success
    ).toBe(false);
  });

  it('freezes the registry and all exported provider metadata recursively', () => {
    const provider = PROVIDER_REGISTRY[0];

    expect(Object.isFrozen(PROVIDER_REGISTRY)).toBe(true);
    expect(Object.isFrozen(provider)).toBe(true);
    expect(Object.isFrozen(provider?.aliases)).toBe(true);
    expect(Object.isFrozen(provider?.openRouterPrefixes)).toBe(true);
  });
});
