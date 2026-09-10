/** Synthetic review data only. Import explicitly; never use as production readiness or output proof. */
import type {
  AgentCreationIntent,
  GeneratedAgentConfiguration,
} from '../entities/agent-creation-intent.js';
import type {
  AgentWorkspace,
  TaskOutputManifest,
  TaskWorkspaceScope,
} from '../entities/agent-workspace.js';
import type { ManagedReadiness, SignedInTester } from '../entities/private-test-account.js';

const timestamp = '2026-09-10T09:00:00.000Z';
export const PRIVATE_TEST_TESTER_FIXTURE = {
  accountId: 'fixture-account',
  clerkUserId: 'user_fixture',
  provisioningId: 'fixture-provisioning',
} satisfies SignedInTester;
const pin = { sourceId: 'fixture-managed-source', modelId: 'fixture/model', effort: null };
export const PRIVATE_TEST_READY_FIXTURE = {
  status: 'ready',
  tester: PRIVATE_TEST_TESTER_FIXTURE,
  allowance: { kind: 'private_test', revision: 0, state: 'available' },
  defaults: { reasoning: pin, fast: pin },
  eligibility: 'unrestricted',
  observedAt: timestamp,
} satisfies ManagedReadiness;
export const PRIVATE_TEST_UNAVAILABLE_FIXTURES = {
  signedOut: { status: 'signed_out' },
  expired: {
    status: 'unavailable',
    tester: null,
    allowance: null,
    reason: 'reauthentication_required',
    observedAt: timestamp,
  },
  exhausted: {
    status: 'unavailable',
    tester: PRIVATE_TEST_TESTER_FIXTURE,
    allowance: { kind: 'private_test', revision: 1, state: 'exhausted' },
    reason: 'allowance_exhausted',
    observedAt: timestamp,
  },
  offline: {
    status: 'unavailable',
    tester: null,
    allowance: null,
    reason: 'service_unavailable',
    observedAt: timestamp,
  },
} satisfies Record<string, ManagedReadiness>;
export const PRIVATE_TEST_CONFIGURATION_FIXTURE = {
  name: 'Client onboarding',
  description: 'Plan a welcoming start for catering clients.',
  persona: 'Help plan practical catering client onboarding. Create clear, useful documents.',
  requirements: ['documents', 'planning'],
} satisfies GeneratedAgentConfiguration;
export const PRIVATE_TEST_CAPTURED_INTENT_FIXTURE = {
  schemaVersion: 1,
  intentId: 'fixture-intent-1',
  profileId: 'fixture-profile',
  accountId: null,
  firstRunId: 'fixture-first-run-1',
  chatScopeId: 'fixture-chat',
  goalMessageId: 'fixture-message',
  goal: 'Help me plan onboarding for my new catering clients. Make me a checklist document.',
  model: null,
  configuration: null,
  work: null,
  admission: null,
  checkpoint: 'captured',
  interruption: null,
  createdAt: timestamp,
  updatedAt: timestamp,
} satisfies AgentCreationIntent;
const configured = {
  ...PRIVATE_TEST_CAPTURED_INTENT_FIXTURE,
  accountId: PRIVATE_TEST_TESTER_FIXTURE.accountId,
  model: { kind: 'managed', pin },
  configuration: PRIVATE_TEST_CONFIGURATION_FIXTURE,
  checkpoint: 'configured',
} satisfies AgentCreationIntent;
const committed = {
  ...configured,
  checkpoint: 'agent_created',
  work: { agentId: 'fixture-agent', taskId: 'fixture-task' },
  admission: {
    request: {
      clientRequestId: 'fixture-start-request',
      agentId: 'fixture-agent',
      taskId: 'fixture-task',
      inputMessageId: configured.goalMessageId,
      content: configured.goal,
      // Structural example only; M06 binds managed funding through the existing start seam.
      provider: { providerId: 'anthropic', modelId: pin.modelId, options: {} },
      projectId: null,
      acknowledgeSensitiveContent: false,
    },
    receipt: null,
  },
} satisfies AgentCreationIntent;
const admitted = {
  ...committed,
  admission: {
    ...committed.admission,
    receipt: {
      runtimeRunId: 'runtime-run-9327ba002c50f5f12f49025a5b23b456',
      productRunId: 'product-run-9327ba002c50f5f12f49025a5b23b456',
    },
  },
} satisfies AgentCreationIntent;
export const PRIVATE_TEST_INTENT_FIXTURES = {
  captured: PRIVATE_TEST_CAPTURED_INTENT_FIXTURE,
  signInCancelled: { ...PRIVATE_TEST_CAPTURED_INTENT_FIXTURE, interruption: 'sign_in_cancelled' },
  configured,
  committed,
  interruptedAfterCommit: { ...committed, interruption: 'network_unavailable' },
  admittedBeforeCheckpoint: admitted,
  running: { ...admitted, checkpoint: 'run_started' },
  finished: { ...admitted, checkpoint: 'finished' },
  laterCreation: {
    ...PRIVATE_TEST_CAPTURED_INTENT_FIXTURE,
    intentId: 'fixture-intent-2',
    firstRunId: null,
  },
  resetFirstRun: {
    ...PRIVATE_TEST_CAPTURED_INTENT_FIXTURE,
    intentId: 'fixture-intent-3',
    firstRunId: 'fixture-first-run-2',
  },
} satisfies Record<string, AgentCreationIntent>;
export const PRIVATE_TEST_WORKSPACE_FIXTURE = {
  schemaVersion: 1,
  workspaceId: 'fixture-workspace',
  profileId: 'fixture-profile',
  agentId: 'fixture-agent',
  rootPath: '/fixture/worksmith/agents/fixture-agent',
  state: 'ready',
} satisfies AgentWorkspace;
export const PRIVATE_TEST_SCOPE_FIXTURE = {
  workspaceId: 'fixture-workspace',
  ...committed.work,
  runId: admitted.admission.receipt.runtimeRunId,
  chatScopeId: 'fixture-chat',
  folderGrantIds: [],
} satisfies TaskWorkspaceScope;
export const PRIVATE_TEST_OUTPUT_FIXTURE = {
  schemaVersion: 1,
  ...committed.work,
  runId: admitted.admission.receipt.runtimeRunId,
  chatScopeId: 'fixture-chat',
  updatedAt: timestamp,
  outputs: [
    {
      id: 'fixture-artifact',
      taskId: 'fixture-task',
      path: '/fixture/worksmith/agents/fixture-agent/outputs/checklist.docx',
      name: 'Client onboarding checklist.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 1024,
      contentHash: 'fixture-hash-not-real-file-evidence',
      createdAt: timestamp,
    },
  ],
} satisfies TaskOutputManifest;
