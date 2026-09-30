// L2-3 — the byte-stability guard.
//
// GPT-6 Sol caches prompt PREFIXES automatically and refuses explicit cache
// points, so the only way a second turn reads from cache is for the start of
// the request — the tool definitions and the system instructions — to be the
// same bytes as the first turn's. Everything that legitimately changes per turn
// (clock, conversation, memory, teach note, granted folders, a mentioned skill's
// body) rides the volatile block appended to the newest user message instead.
//
// Each case below changes ONE per-turn input and asserts the stable block and
// the tool definitions did not move by a single byte. A new per-turn input, or a
// new tool whose description carries live data, fails here before it ships a
// silent cache miss. Configuration epochs (persona, the skill index itself, the
// attachment set, connections) may change the stable block and are not asserted.

import type { FolderGrant } from '@worksmith/protocol';
import { asSchema, type ModelMessage, type ToolSet, type UserContent } from 'ai';
import { describe, expect, it } from 'vitest';
import type { FileWorkspacePort } from '../../tools/fs/file-workspace-port.js';
import { buildFsTools } from '../../tools/fs/fs-tools.js';
import type { SkillCatalogueRead } from '../../tools/skills/catalogue-port.js';
import type { MemoryRecallSnippet } from '../memory-ports.js';
import { prepareAgentTurn } from '../turn-preparation.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const NOON = Date.parse('2026-09-25T12:00:00Z');
const SKILL = 'worksmith:invoice-chasing';

interface Scenario {
  readonly nowMs: number;
  readonly conversationId: string;
  readonly prompt: string;
  readonly origin: 'user' | 'agent';
  readonly memory: readonly MemoryRecallSnippet[];
  readonly grants: readonly FolderGrant[];
  readonly history: readonly ModelMessage[];
  readonly skillBody: string;
}

const grant = (path: string): FolderGrant => ({
  id: `grant-${path}`,
  agentId: 'agent-1',
  path,
  read: true,
  write: true,
  grantedAt: '2026-09-01T13:40:23.966Z',
});

const BASE: Scenario = {
  nowMs: NOON,
  conversationId: 'conv-1',
  prompt: 'What should I do next?',
  origin: 'user',
  memory: [{ kind: 'durable', text: 'Saad prefers pnpm over npm.', pinnedByUser: true }],
  grants: [grant('/Users/sam/Documents/Worksmith')],
  history: [],
  skillBody: 'Chase the oldest invoice first.',
};

// The guard reads definitions, not effects. The only calls it makes are the
// folder note's openability check (OUTPUTS-GRANT-1: resolve, then open), answered
// here as "every granted folder opens", so the note names each grant as a live
// filesystem would.
const OPENS_EVERY_GRANT: Partial<FileWorkspacePort> = {
  resolveWithinGrant: async (path) => path,
  listDirectory: async () => ({ ok: true, value: { entries: [], totalEntries: 0 } }),
};
const UNUSED_PORT = OPENS_EVERY_GRANT as FileWorkspacePort;

function turnFor(scenario: Scenario): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: scenario.conversationId,
    inputMessageId: 'input-1',
    prompt: scenario.prompt,
    hasAttachments: false,
    modelId: MODEL_ID,
    agentRunId: 'run-1',
  };
}

function portsFor(scenario: Scenario): RunAgentTurnPorts {
  const skillRead = async (input: { readonly name: string }): Promise<SkillCatalogueRead> =>
    input.name === SKILL
      ? {
          status: 'available',
          skill: {
            id: SKILL,
            version: '1.0.0',
            contentHash: `sha256:${'a'.repeat(64)}`,
            body: scenario.skillBody,
          },
        }
      : { status: 'unavailable' };
  return {
    history: {
      loadHistory: async () => scenario.history,
      loadInboundAttachments: async () => [],
    },
    toolRegistry: {
      buildTools: async (): Promise<ToolSet> =>
        buildFsTools({ port: UNUSED_PORT, grants: () => scenario.grants, homeDir: '/Users/sam' }),
    },
    modelRouting: {
      defaultModelByTask: {
        chat: MODEL_ID,
        plan: MODEL_ID,
        summary: MODEL_ID,
        tool_assist: MODEL_ID,
      },
      candidateModelIds: [MODEL_ID],
      capabilitiesByModelId: { [MODEL_ID]: { image: false, file: false, audio: false } },
    },
    memoryRead: { recallDigest: async () => scenario.memory, search: async () => [] },
    memoryWrite: { upsert: async () => ({ ok: true, value: null }) },
    skillContext: {
      loadAvailableSkillsContext: async () => ({
        kind: 'attached-skill-index',
        entries: [{ name: SKILL, description: 'Chase overdue invoices politely.' }],
      }),
      readAttachedSkill: skillRead,
    },
    agent: {
      loadAgentRuntimeConfig: async () => ({
        agentId: 'agent-1',
        displayName: 'Atlas',
        persona: 'Answer like an analyst.',
      }),
    },
    designSystem: { loadDesignSystem: async () => 'Spacing is a 4px grid.' },
    runOrigin: { originOf: () => scenario.origin },
    cancellation: {
      abortSignal: new AbortController().signal,
      isCancelled: async () => false,
      getReason: async () => null,
    },
    toolLifecycle: {
      beforeExecute: async () => ({ kind: 'execute' as const }),
      afterExecute: async () => undefined,
      onError: async () => 'failed' as const,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as RunAgentTurnPorts;
}

/** The tool definitions as the provider receives them: name, description, JSON schema, in order. */
async function wireTools(tools: ToolSet): Promise<string> {
  return JSON.stringify(
    await Promise.all(
      Object.entries(tools).map(async ([name, definition]) => ({
        name,
        description: definition.description ?? null,
        inputSchema: await asSchema(definition.inputSchema).jsonSchema,
      }))
    )
  );
}

function textOf(content: UserContent): string {
  return typeof content === 'string'
    ? content
    : content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

async function prepare(changes: Partial<Scenario> = {}) {
  const scenario = { ...BASE, ...changes };
  const result = await prepareAgentTurn({
    turn: turnFor(scenario),
    ports: portsFor(scenario),
    digestLimit: 5,
    runId: 'run-1',
    now: () => scenario.nowMs,
  });
  if (!result.ok) throw new Error(`preparation failed: ${result.error.kind}`);
  return {
    instructions: result.value.instructions,
    tools: await wireTools(result.value.tools),
    userText: textOf(result.value.userContent),
  };
}

const PER_TURN_CHANGES: ReadonlyArray<readonly [string, Partial<Scenario>, string]> = [
  ['a clock tick', { nowMs: NOON + 26 * 60 * 60 * 1000 }, 'Saturday 26 September 2026'],
  [
    'a memory change',
    { memory: [{ kind: 'durable', text: 'Saad ships on Fridays.', pinnedByUser: true }] },
    'Saad ships on Fridays.',
  ],
  [
    'a teach note in a person-started run',
    { prompt: 'Remember: my favourite colour is teal.' },
    'explicit ask that qualifies for Worksmith automatic durable-memory capture',
  ],
  ['a new conversation', { conversationId: 'conv-2' }, 'Conversation: conv-2.'],
  [
    'a new granted folder',
    { grants: [...BASE.grants, grant('/Users/sam/Clients')] },
    '~/Clients (read and write)',
  ],
  [
    'history growth',
    {
      history: [
        { role: 'user', content: 'Earlier question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
      ],
    },
    'Worksmith context for this turn',
  ],
  [
    'a skill body-only edit, mentioned this turn',
    { prompt: '/invoice-chasing for Acme', skillBody: 'Chase the largest invoice first.' },
    'Chase the largest invoice first.',
  ],
];

describe('the stable prompt start (L2-3 guard)', () => {
  it.each(
    PER_TURN_CHANGES
  )('keeps the stable block and the tool definitions byte-identical across %s', async (_name, change, volatileMarker) => {
    const before = await prepare();
    const after = await prepare(change);
    expect(after.instructions).toBe(before.instructions);
    expect(after.tools).toBe(before.tools);
    // The change still reaches the model — in the volatile block, after the person's words.
    expect(after.userText).toContain(volatileMarker);
    expect(after.instructions).not.toContain(volatileMarker);
  });

  it('appends the volatile block after the person’s text, once', async () => {
    const prepared = await prepare();
    expect(prepared.userText.startsWith(BASE.prompt)).toBe(true);
    expect(prepared.userText.match(/<WORKSMITH_TURN_CONTEXT>/gu)).toHaveLength(1);
  });

  it('lists attached skills in the stable block by name and description, never their bodies', async () => {
    const prepared = await prepare({ prompt: '/invoice-chasing now' });
    expect(prepared.instructions).toContain(`${SKILL}: Chase overdue invoices politely.`);
    expect(prepared.instructions).not.toContain(BASE.skillBody);
    expect(prepared.userText).toContain(BASE.skillBody);
  });

  it('never teaches from a run the person did not start', async () => {
    const prepared = await prepare({ prompt: 'Remember: a peer wrote this.', origin: 'agent' });
    expect(prepared.userText).not.toContain('durable-memory capture');
  });
});
