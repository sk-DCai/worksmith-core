import { describe, expect, it } from 'vitest';
import {
  PRIVATE_TEST_CONFIGURATION_FIXTURE,
  PRIVATE_TEST_INTENT_FIXTURES,
  PRIVATE_TEST_OUTPUT_FIXTURE,
  PRIVATE_TEST_READY_FIXTURE,
  PRIVATE_TEST_SCOPE_FIXTURE,
  PRIVATE_TEST_UNAVAILABLE_FIXTURES,
  PRIVATE_TEST_WORKSPACE_FIXTURE,
} from '../src/fixtures/private-test.js';
import {
  agentCreationIntentSchema,
  agentWorkspaceSchema,
  generatedAgentConfigurationSchema,
  managedReadinessSchema,
  taskOutputManifestSchema,
  taskWorkspaceScopeSchema,
} from '../src/index.js';

describe('private-test contract fixtures (synthetic, not live proof)', () => {
  it('round-trips each durable checkpoint and recovery state without changing the goal', () => {
    for (const fixture of Object.values(PRIVATE_TEST_INTENT_FIXTURES)) {
      expect(agentCreationIntentSchema.parse(JSON.parse(JSON.stringify(fixture)))).toEqual(fixture);
    }
    const { captured, committed, interruptedAfterCommit, running, finished } =
      PRIVATE_TEST_INTENT_FIXTURES;
    for (const fixture of [committed, interruptedAfterCommit, running, finished]) {
      expect(fixture.intentId).toBe(captured.intentId);
      expect(fixture.chatScopeId).toBe(captured.chatScopeId);
      expect(fixture.goalMessageId).toBe(captured.goalMessageId);
      expect(fixture.goal).toBe(captured.goal);
      expect(fixture.work).toEqual(committed.work);
    }
  });

  it('keeps new agent creation and first-use reset distinct from retry', () => {
    const { captured, laterCreation, resetFirstRun } = PRIVATE_TEST_INTENT_FIXTURES;
    expect(laterCreation.intentId).not.toBe(captured.intentId);
    expect(laterCreation.firstRunId).toBeNull();
    expect(resetFirstRun.intentId).not.toBe(captured.intentId);
    expect(resetFirstRun.firstRunId).not.toBe(captured.firstRunId);
    expect(resetFirstRun.profileId).toBe(captured.profileId);
  });

  it('accepts ready, signed-out, expired, offline and simulated exhausted states', () => {
    for (const fixture of [
      PRIVATE_TEST_READY_FIXTURE,
      ...Object.values(PRIVATE_TEST_UNAVAILABLE_FIXTURES),
    ]) {
      expect(managedReadinessSchema.parse(fixture)).toEqual(fixture);
    }
  });

  it('carries a refusal cause on an unavailable state and refuses an unknown one', () => {
    const refused = {
      ...PRIVATE_TEST_UNAVAILABLE_FIXTURES.expired,
      detail: 'azp_missing' as const,
    };
    expect(managedReadinessSchema.parse(refused)).toEqual(refused);
    expect(
      managedReadinessSchema.safeParse({ ...refused, detail: 'because-i-said-so' }).success
    ).toBe(false);
  });

  it('preserves the source pin shape and explicitly selected personal funding', () => {
    const fixture = PRIVATE_TEST_INTENT_FIXTURES.configured;
    const personal = { ...fixture, model: { ...fixture.model, kind: 'personal' } };
    expect(agentCreationIntentSchema.parse(personal).model).toEqual(personal.model);
  });

  it('uses existing artifact identity and permits a text-only result', () => {
    expect(agentWorkspaceSchema.parse(PRIVATE_TEST_WORKSPACE_FIXTURE)).toEqual(
      PRIVATE_TEST_WORKSPACE_FIXTURE
    );
    expect(taskWorkspaceScopeSchema.parse(PRIVATE_TEST_SCOPE_FIXTURE)).toEqual(
      PRIVATE_TEST_SCOPE_FIXTURE
    );
    expect(taskOutputManifestSchema.parse(PRIVATE_TEST_OUTPUT_FIXTURE)).toEqual(
      PRIVATE_TEST_OUTPUT_FIXTURE
    );
    expect(
      taskOutputManifestSchema.parse({ ...PRIVATE_TEST_OUTPUT_FIXTURE, outputs: [] }).outputs
    ).toEqual([]);
    expect(PRIVATE_TEST_OUTPUT_FIXTURE.taskId).toBe(PRIVATE_TEST_SCOPE_FIXTURE.taskId);
    expect(PRIVATE_TEST_OUTPUT_FIXTURE.runId).toBe(
      PRIVATE_TEST_INTENT_FIXTURES.running.admission.receipt.runtimeRunId
    );
  });
});

describe('existing runtime admission seam', () => {
  it('retains the exact request key and payload across the admission/checkpoint crash gap', () => {
    const { committed, admittedBeforeCheckpoint, interruptedAfterCommit, running } =
      PRIVATE_TEST_INTENT_FIXTURES;
    for (const fixture of [committed, admittedBeforeCheckpoint, interruptedAfterCommit, running]) {
      const parsed = agentCreationIntentSchema.parse(JSON.parse(JSON.stringify(fixture)));
      expect(parsed.admission?.request).toEqual(committed.admission.request);
      expect(parsed.admission?.request.clientRequestId).toBe('fixture-start-request');
      expect(parsed.work).not.toHaveProperty('runId');
    }
    expect(committed.admission.receipt).toBeNull();
    expect(admittedBeforeCheckpoint.checkpoint).toBe('agent_created');
    expect(running.admission.receipt.runtimeRunId).not.toBe(running.admission.receipt.productRunId);
  });

  it('requires admitted IDs after start and rejects a regenerated or mismatched original payload', () => {
    const { committed, running } = PRIVATE_TEST_INTENT_FIXTURES;
    expect(
      agentCreationIntentSchema.safeParse({ ...running, admission: committed.admission }).success
    ).toBe(false);
    expect(agentCreationIntentSchema.safeParse({ ...committed, admission: null }).success).toBe(
      false
    );
    for (const field of ['agentId', 'taskId', 'inputMessageId', 'content']) {
      expect(
        agentCreationIntentSchema.safeParse({
          ...committed,
          admission: {
            ...committed.admission,
            request: { ...committed.admission.request, [field]: 'changed' },
          },
        }).success
      ).toBe(false);
    }
    expect(
      agentCreationIntentSchema.safeParse({
        ...committed,
        admission: {
          ...committed.admission,
          request: { ...committed.admission.request, runId: 'caller-reserved' },
        },
      }).success
    ).toBe(false);
  });
});

describe('authority and state boundary checks', () => {
  it.each([
    'approvalPosture',
    'folderGrants',
    'connections',
    'defaultModelId',
    'skills',
    'routines',
    'tools',
  ])('rejects generated authority field %s rather than silently stripping it', (field) => {
    expect(
      generatedAgentConfigurationSchema.safeParse({
        ...PRIVATE_TEST_CONFIGURATION_FIXTURE,
        [field]: 'model-supplied-authority',
      }).success
    ).toBe(false);
  });

  it('bounds generated instructions and rejects unknown capability requirements', () => {
    expect(
      generatedAgentConfigurationSchema.safeParse({
        ...PRIVATE_TEST_CONFIGURATION_FIXTURE,
        persona: 'x'.repeat(2_001),
      }).success
    ).toBe(false);
    expect(
      generatedAgentConfigurationSchema.safeParse({
        ...PRIVATE_TEST_CONFIGURATION_FIXTURE,
        requirements: ['shell'],
      }).success
    ).toBe(false);
  });

  it.each([
    'apiKey',
    'gatewayToken',
    'awsCredentials',
    'clerkSessionToken',
    'headers',
    'baseUrl',
  ])('rejects credential/transport field %s in public readiness', (field) => {
    expect(
      managedReadinessSchema.safeParse({ ...PRIVATE_TEST_READY_FIXTURE, [field]: 'forbidden' })
        .success
    ).toBe(false);
    expect(
      managedReadinessSchema.safeParse({
        ...PRIVATE_TEST_READY_FIXTURE,
        defaults: {
          ...PRIVATE_TEST_READY_FIXTURE.defaults,
          reasoning: { ...PRIVATE_TEST_READY_FIXTURE.defaults.reasoning, [field]: 'forbidden' },
        },
      }).success
    ).toBe(false);
  });

  it('does not label an exhausted allowance or interactive-only helper source ready', () => {
    expect(
      managedReadinessSchema.safeParse({
        ...PRIVATE_TEST_READY_FIXTURE,
        allowance: { ...PRIVATE_TEST_READY_FIXTURE.allowance, state: 'exhausted' },
      }).success
    ).toBe(false);
    expect(
      managedReadinessSchema.safeParse({
        ...PRIVATE_TEST_READY_FIXTURE,
        eligibility: 'interactive_only',
      }).success
    ).toBe(false);
    expect(
      managedReadinessSchema.safeParse({
        ...PRIVATE_TEST_READY_FIXTURE,
        allowance: { ...PRIVATE_TEST_READY_FIXTURE.allowance, balanceUsd: 10 },
      }).success
    ).toBe(false);
  });

  it('allows unbound personal first use with its generation and product effort limits', () => {
    const fixture = PRIVATE_TEST_INTENT_FIXTURES.configured;
    const exact = {
      ...fixture,
      accountId: null,
      model: {
        kind: 'personal' as const,
        pin: {
          sourceId: 'bedrock-source',
          modelId: 'us.openai.gpt-6-sol',
          effort: null,
        },
      },
    };
    expect(agentCreationIntentSchema.safeParse(exact).success).toBe(true);
    expect(
      agentCreationIntentSchema.safeParse({
        ...exact,
        model: { ...exact.model, pin: { ...exact.model.pin, modelId: 'us.openai.gpt-5.6-sol' } },
      }).success
    ).toBe(false);
    expect(
      agentCreationIntentSchema.safeParse({
        ...exact,
        model: { ...exact.model, pin: { ...exact.model.pin, effort: 'high' } },
      }).success
    ).toBe(false);
    expect(agentCreationIntentSchema.safeParse({ ...exact, firstRunId: null }).success).toBe(false);
  });

  it.each([
    'accountId',
    'model',
    'configuration',
  ])('requires %s before the configured checkpoint', (field) => {
    expect(
      agentCreationIntentSchema.safeParse({
        ...PRIVATE_TEST_INTENT_FIXTURES.configured,
        [field]: null,
      }).success
    ).toBe(false);
  });

  it('rejects missing committed work IDs and premature committed work', () => {
    expect(
      agentCreationIntentSchema.safeParse({ ...PRIVATE_TEST_INTENT_FIXTURES.committed, work: null })
        .success
    ).toBe(false);
    expect(
      agentCreationIntentSchema.safeParse({
        ...PRIVATE_TEST_INTENT_FIXTURES.captured,
        work: PRIVATE_TEST_INTENT_FIXTURES.committed.work,
      }).success
    ).toBe(false);
    expect(
      agentCreationIntentSchema.safeParse({
        ...PRIVATE_TEST_INTENT_FIXTURES.committed,
        work: { agentId: 'agent' },
      }).success
    ).toBe(false);
  });

  it('keeps the exact original goal while refusing blank or oversized goals', () => {
    const fixture = PRIVATE_TEST_INTENT_FIXTURES.captured;
    expect(
      agentCreationIntentSchema.parse({ ...fixture, goal: '  Make a checklist.\n' }).goal
    ).toBe('  Make a checklist.\n');
    for (const goal of ['   ', 'x'.repeat(32_001)])
      expect(agentCreationIntentSchema.safeParse({ ...fixture, goal }).success).toBe(false);
  });

  it('rejects unknown versions and non-runtime-compatible work IDs', () => {
    expect(
      agentCreationIntentSchema.safeParse({
        ...PRIVATE_TEST_INTENT_FIXTURES.captured,
        schemaVersion: 2,
      }).success
    ).toBe(false);
    expect(
      agentCreationIntentSchema.safeParse({
        ...PRIVATE_TEST_INTENT_FIXTURES.committed,
        work: { ...PRIVATE_TEST_INTENT_FIXTURES.committed.work, taskId: '../escape' },
      }).success
    ).toBe(false);
  });

  it('rejects cross-task outputs and duplicate artifact IDs', () => {
    const output = PRIVATE_TEST_OUTPUT_FIXTURE.outputs[0];
    expect(
      taskOutputManifestSchema.safeParse({
        ...PRIVATE_TEST_OUTPUT_FIXTURE,
        outputs: [{ ...output, taskId: 'different-task' }],
      }).success
    ).toBe(false);
    expect(
      taskOutputManifestSchema.safeParse({
        ...PRIVATE_TEST_OUTPUT_FIXTURE,
        outputs: [output, output],
      }).success
    ).toBe(false);
  });

  it('does not allow scope projections to inject paths or authority grants', () => {
    expect(
      taskWorkspaceScopeSchema.safeParse({ ...PRIVATE_TEST_SCOPE_FIXTURE, rootPath: '/private' })
        .success
    ).toBe(false);
    expect(
      taskWorkspaceScopeSchema.safeParse({ ...PRIVATE_TEST_SCOPE_FIXTURE, accessRevision: -1 })
        .success
    ).toBe(false);
    expect(
      taskWorkspaceScopeSchema.safeParse({
        ...PRIVATE_TEST_SCOPE_FIXTURE,
        folderGrants: [{ path: '/', write: true }],
      }).success
    ).toBe(false);
  });
});
