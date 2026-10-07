// P12 — the model is told the time, and the capability epoch does not move.
//
// The two halves are one test file on purpose. A time fragment is trivial to
// add and easy to add in the wrong lane: fold it into the capability surface and
// every agent re-fingerprints every minute, every stored transcript summary
// becomes unservable, and the failure shows up days later as a cache that never
// hits. So the fragment reaching the prompt and the epoch staying still are
// pinned side by side.

import { describe, expect, it } from 'vitest';

import { buildCurrentTimeFragment } from '../../prompts/fragment-builders.js';
import type { CodeToolPort } from '../../tools/code/code-port.js';
import { buildCodeTools } from '../../tools/code/code-tools.js';
import {
  releaseSkillRunBudget,
  reserveSkillRunCharacters,
} from '../../tools/skills/skill-run-budget.js';
import { canonicalHash } from '../canonical-hash.js';
import { computeCapabilityEpoch } from '../capability-epoch.js';
import { prepareAgentTurn } from '../turn-preparation.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
const MONDAY_AFTERNOON = Date.parse('2026-09-14T15:32:00Z');

function turn(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'what day is it?',
    hasAttachments: false,
    modelId: MODEL_ID,
    taskId: 'task-1',
    agentRunId: 'run-1',
    ...overrides,
  };
}

function ports(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
  return {
    history: { loadHistory: async () => [], loadInboundAttachments: async () => [] },
    toolRegistry: { buildTools: async () => ({}) },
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
    memoryRead: { recallDigest: async () => [], search: async () => [] },
    memoryWrite: { upsert: async () => ({ ok: true, value: null }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: {
      loadAgentRuntimeConfig: async () => ({
        agentId: 'agent-1',
        displayName: 'Atlas',
        persona: 'Answer like an analyst.',
      }),
    },
    designSystem: { loadDesignSystem: async () => 'Spacing is a 4px grid.' },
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
    ...overrides,
  } as unknown as RunAgentTurnPorts;
}

async function prepareAt(nowMs: number) {
  const result = await prepareAgentTurn({
    turn: turn(),
    ports: ports(),
    digestLimit: 5,
    runId: 'run-1',
    now: () => nowMs,
  });
  if (!result.ok) throw new Error(`preparation failed: ${result.error.kind}`);
  return result.value;
}

/** The text the model reads in this turn's user message, volatile block included. */
function userText(prepared: Awaited<ReturnType<typeof prepareAt>>): string {
  const content = prepared.userContent;
  return typeof content === 'string'
    ? content
    : content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** The epoch as `runAgentTurn` computes it: the prepared surface plus the tools. */
function epochOf(surface: Awaited<ReturnType<typeof prepareAt>>['capabilitySurface']) {
  return computeCapabilityEpoch({
    ...surface,
    toolRoster: ['fs.read'],
    toolDefinitionHash: 'sha256:tools',
  });
}

describe('the prompt states the time', () => {
  // L2-3: the clock rides the volatile block, so clock drift moves no fragment
  // of the cached stable block at all.
  it('moves no stable fragment when the clock drifts', async () => {
    const early = await prepareAt(MONDAY_AFTERNOON);
    const later = await prepareAt(MONDAY_AFTERNOON + 60_000);
    expect(later.instructionFragments).toEqual(early.instructionFragments);
  });

  it('records a custom string-only prompt as opaque, preserving every byte', async () => {
    const instructions = '  custom\n\nbytes  ';
    const result = await prepareAgentTurn({
      turn: turn(),
      ports: ports({ promptBuilder: { build: () => instructions } }),
      digestLimit: 5,
      runId: 'run-1',
      now: () => MONDAY_AFTERNOON,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.instructions).toBe(instructions);
    expect(result.value.instructionFragments).toEqual([
      { name: 'instructions (opaque)', hash: await canonicalHash(instructions) },
    ]);
  });

  it('renders the turn clock, in the host zone, into the turn’s volatile block', async () => {
    const prepared = await prepareAt(MONDAY_AFTERNOON);
    // The zone is the machine's, so the expectation is built from the same two
    // inputs the turn passes down rather than hard-coded to one timezone. What
    // is pinned is that the INSTANT is the loop's injected clock — not
    // `Date.now()` — and that the sentence reaches the model in the user
    // message's volatile block, never the cached instructions (L2-3).
    const expected = buildCurrentTimeFragment({
      nowMs: MONDAY_AFTERNOON,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(expected).not.toBeNull();
    expect(userText(prepared)).toContain(expected?.text);
    expect(prepared.instructions).not.toContain(expected?.text);
    // One plain sentence, and it says day, clock and zone. The zone is the
    // host's own name for it: an IANA id, `UTC`, or an offset such as `+00:00`
    // (what a GMT machine resolves to).
    expect(userText(prepared)).toMatch(
      /Today is \w+ \d{1,2} \w+ 2026, and it was \d{2}:\d{2} \([\w/+:-]+\) on the user's computer when this turn started\./u
    );
  });

  it('moves with the clock, once per turn', async () => {
    const early = await prepareAt(MONDAY_AFTERNOON);
    const later = await prepareAt(MONDAY_AFTERNOON + 60_000);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(userText(early)).not.toBe(userText(later));
    expect(early.instructions).toBe(later.instructions);
    expect(userText(later)).toContain(
      buildCurrentTimeFragment({ nowMs: MONDAY_AFTERNOON + 60_000, timeZone: zone })?.text
    );
  });
});

describe('forced skill mention refusal', () => {
  it('tells the model, logs a fixed receipt and freezes a volatile usage fragment', async () => {
    const runId = 'runtime-mention-refusal';
    const skillId = 'worksmith:planning';
    const line = `Skill ${skillId} was NOT loaded: the remaining skill text budget for this run is too small.`;
    const warnings: string[] = [];
    try {
      expect(reserveSkillRunCharacters({ runId, agentId: 'agent-1' }, 10_998).ok).toBe(true);
      const result = await prepareAgentTurn({
        turn: turn({ prompt: 'Use /planning for this.' }),
        ports: ports({
          skillContext: {
            loadAvailableSkillsContext: async () => ({
              kind: 'attached-skill-index',
              entries: [{ name: skillId, description: 'Planning help' }],
            }),
            readAttachedSkill: async () => ({
              status: 'available',
              skill: {
                id: skillId,
                version: '1.0.0',
                contentHash: `sha256:${'a'.repeat(64)}`,
                body: 'read me',
              },
            }),
          },
          logger: {
            info: () => {},
            warn: (message) => {
              warnings.push(message);
              throw new Error('synthetic logging fault');
            },
            error: () => {},
          },
        }),
        digestLimit: 5,
        runId,
        now: () => MONDAY_AFTERNOON,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(userText(result.value)).toContain(line);
      expect(result.value.instructionFragments).toContainEqual({
        name: `volatile:skill-refused:${skillId}`,
        hash: await canonicalHash(line),
      });
      expect(warnings).toContain('mentioned skill was not loaded');
    } finally {
      releaseSkillRunBudget(runId);
    }
  });

  it('collapses excess volatile skill names within the 32-fragment usage limit', async () => {
    const runId = 'runtime-many-skill-mentions';
    const names = Array.from({ length: 40 }, (_, index) => `worksmith:s${index}`);
    try {
      const result = await prepareAgentTurn({
        turn: turn({
          prompt: names.map((name) => `/${name.slice('worksmith:'.length)}`).join(' '),
        }),
        ports: ports({
          skillContext: {
            loadAvailableSkillsContext: async () => ({
              kind: 'attached-skill-index',
              entries: names.map((name) => ({ name, description: 'Short skill' })),
            }),
            readAttachedSkill: async ({ name }) => ({
              status: 'available',
              skill: {
                id: name,
                version: '1.0.0',
                contentHash: `sha256:${'a'.repeat(64)}`,
                body: 'x',
              },
            }),
          },
        }),
        digestLimit: 5,
        runId,
        now: () => MONDAY_AFTERNOON,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(userText(result.value)).toContain('Skill worksmith:s39');
      expect(result.value.instructionFragments.length).toBeLessThanOrEqual(31);
      expect(
        result.value.instructionFragments.some(({ name }) => /^volatile:skills\+\d+$/u.test(name))
      ).toBe(true);
    } finally {
      releaseSkillRunBudget(runId);
    }
  });

  it('keeps a late refusal visible in usage fragments before collapsing loads', async () => {
    const runId = 'runtime-refusal-priority';
    const loadedNames = Array.from({ length: 40 }, (_, index) => `worksmith:s${index}`);
    const missing = 'pack:missing';
    const names = [...loadedNames, missing];
    try {
      const result = await prepareAgentTurn({
        turn: turn({
          prompt: names.map((name) => `/${name.slice(name.indexOf(':') + 1)}`).join(' '),
        }),
        ports: ports({
          skillContext: {
            loadAvailableSkillsContext: async () => ({
              kind: 'attached-skill-index',
              entries: names.map((name) => ({ name, description: 'Short skill' })),
            }),
            readAttachedSkill: async ({ name }) =>
              name === missing
                ? { status: 'unavailable' }
                : {
                    status: 'available',
                    skill: {
                      id: name,
                      version: '1.0.0',
                      contentHash: `sha256:${'a'.repeat(64)}`,
                      body: 'x',
                    },
                  },
          },
        }),
        digestLimit: 5,
        runId,
        now: () => MONDAY_AFTERNOON,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const line = `Skill ${missing} was NOT loaded: the skill is unavailable to this agent.`;
      expect(userText(result.value)).toContain(line);
      expect(result.value.instructionFragments).toContainEqual({
        name: `volatile:skill-refused:${missing}`,
        hash: await canonicalHash(line),
      });
      expect(
        result.value.instructionFragments.some(({ name }) => name.startsWith('volatile:skills+'))
      ).toBe(true);
    } finally {
      releaseSkillRunBudget(runId);
    }
  });

  it('aggregates excess refusals with every omitted id and count in the hash', async () => {
    const runId = 'runtime-many-skill-refusals';
    const names = Array.from({ length: 40 }, (_, index) => `pack:missing-${index}`);
    try {
      const result = await prepareAgentTurn({
        turn: turn({ prompt: names.map((name) => `/${name.slice('pack:'.length)}`).join(' ') }),
        ports: ports({
          skillContext: {
            loadAvailableSkillsContext: async () => ({
              kind: 'attached-skill-index',
              entries: names.map((name) => ({ name, description: 'Missing skill' })),
            }),
            readAttachedSkill: async () => ({ status: 'unavailable' }),
          },
        }),
        digestLimit: 5,
        runId,
        now: () => MONDAY_AFTERNOON,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const line = (name: string) =>
        `Skill ${name} was NOT loaded: the skill is unavailable to this agent.`;
      for (const name of names) expect(userText(result.value)).toContain(line(name));
      const individual = new Set(
        result.value.instructionFragments
          .filter(({ name }) => name.startsWith('volatile:skill-refused:'))
          .map(({ name }) => name.slice('volatile:skill-refused:'.length))
      );
      const omitted = names.filter((name) => !individual.has(name));
      expect(omitted.length).toBeGreaterThan(0);
      expect(result.value.instructionFragments).toContainEqual({
        name: `volatile:skill-refused+${omitted.length}`,
        hash: await canonicalHash({
          omittedCount: omitted.length,
          omittedSections: omitted.map((name) => ({
            name: `volatile:skill-refused:${name}`,
            text: line(name),
          })),
        }),
      });
      expect(result.value.instructionFragments.length).toBeLessThanOrEqual(31);
    } finally {
      releaseSkillRunBudget(runId);
    }
  });
});

describe('the capability epoch does not move with the clock', () => {
  it('fingerprints byte-identically across two times a minute and a day apart', async () => {
    const surfaces = await Promise.all(
      [MONDAY_AFTERNOON, MONDAY_AFTERNOON + 60_000, MONDAY_AFTERNOON + 24 * 60 * 60_000].map(
        async (nowMs) => (await prepareAt(nowMs)).capabilitySurface
      )
    );

    // The surface itself carries no clock — that is the property, stated before
    // it is hashed, so a failure names the field that leaked rather than an
    // opaque hash mismatch.
    for (const surface of surfaces) expect(surface).toEqual(surfaces[0]);

    const epochs = await Promise.all(surfaces.map(epochOf));
    expect(new Set(epochs.map((epoch) => epoch.epoch)).size).toBe(1);
    expect(epochs[0]?.epoch).toBe(epochs[2]?.epoch);
  });

  it('still moves when the AGENT moves', async () => {
    const base = await prepareAt(MONDAY_AFTERNOON);
    const rewritten = await prepareAgentTurn({
      turn: turn(),
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => ({
            agentId: 'agent-1',
            displayName: 'Atlas',
            persona: 'Answer like a lawyer.',
          }),
        },
      } as Partial<RunAgentTurnPorts>),
      digestLimit: 5,
      runId: 'run-1',
      now: () => MONDAY_AFTERNOON,
    });
    if (!rewritten.ok) throw new Error('preparation failed');

    expect((await epochOf(base.capabilitySurface)).epoch).not.toBe(
      (await epochOf(rewritten.value.capabilitySurface)).epoch
    );
  });
});

// CL-864: the app's guidance for an agent follows its posture. It is stated in
// the stable prompt, never under the user's heading and never in the persona
// surface; the posture still moves the epoch, through the tools it offers.
describe("a posture change and the app's guidance", () => {
  const WITHHELD = "You can't run code or scripts at your current permission.";

  async function prepareAtPosture(posture: string) {
    const result = await prepareAgentTurn({
      turn: turn(),
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => ({
            agentId: 'agent-1',
            displayName: 'Atlas',
            persona: 'Answer like an analyst.',
            ...(posture === 'full-access' ? {} : { guidance: WITHHELD }),
          }),
        },
        toolRegistry: {
          buildTools: async () =>
            buildCodeTools({
              enabled: true,
              // Never called: the test reads which tools are offered, not what they do.
              port: { run: async () => ({}) } as unknown as CodeToolPort,
              posture: () => posture,
              maximumSeconds: 60,
            }),
        },
      } as Partial<RunAgentTurnPorts>),
      digestLimit: 5,
      runId: 'run-1',
      now: () => MONDAY_AFTERNOON,
    });
    if (!result.ok) throw new Error(`preparation failed: ${result.error.kind}`);
    return result.value;
  }

  it('moves the prompt and the offered tools, and leaves the persona surface alone', async () => {
    const below = await prepareAtPosture('ask-before-changes');
    const full = await prepareAtPosture('full-access');

    expect(below.instructions).toContain(`${WITHHELD}\n\nThe user configured this agent`);
    expect(full.instructions).not.toContain(WITHHELD);
    expect(Object.keys(below.tools)).not.toContain('code.run');
    expect(Object.keys(full.tools)).toContain('code.run');

    expect(below.capabilitySurface).toEqual(full.capabilitySurface);
    const epoch = (prepared: typeof below) =>
      computeCapabilityEpoch({
        ...prepared.capabilitySurface,
        toolRoster: Object.keys(prepared.tools),
        toolDefinitionHash: 'sha256:tools',
      });
    expect((await epoch(below)).epoch).not.toBe((await epoch(full)).epoch);
  });
});

// An approval or pause resumes the run in process and prepares the turn again;
// the chosen skill's body is the same one, so it must not be charged twice.
describe('re-preparing a turn after an approval resume (L4-3b)', () => {
  it.each([
    ['a large body', 5_545],
    ['a small body', 3_000],
  ])('keeps %s charged once and still admits a later skill that fits', async (_, size) => {
    const runId = `runtime-resume-skill-${size}`;
    const skillId = 'worksmith:spreadsheets';
    const warnings: string[] = [];
    const prepare = () =>
      prepareAgentTurn({
        turn: turn({ prompt: 'Tidy this sheet.', skillIds: [skillId] }),
        ports: ports({
          skillContext: {
            loadAvailableSkillsContext: async () => ({
              kind: 'attached-skill-index',
              entries: [{ name: skillId, description: 'Spreadsheet help' }],
            }),
            readAttachedSkill: async () => ({
              status: 'available',
              skill: {
                id: skillId,
                version: '2.0.0',
                contentHash: `sha256:${'a'.repeat(64)}`,
                body: 's'.repeat(size),
              },
            }),
          },
          logger: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
        }),
        digestLimit: 5,
        runId,
        now: () => MONDAY_AFTERNOON,
      });
    const scope = { runId, agentId: 'agent-1' };
    try {
      expect((await prepare()).ok).toBe(true);
      expect(reserveSkillRunCharacters(scope, 0).loadedThisTurn).toBe(size);

      const resumed = await prepare();

      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      expect(userText(resumed.value)).not.toContain('was NOT loaded');
      expect(warnings).not.toContain('mentioned skill was not loaded');
      expect(reserveSkillRunCharacters(scope, 0).loadedThisTurn).toBe(size);
      // A genuinely new body that fits under the true 11,000 is still admitted.
      expect(reserveSkillRunCharacters(scope, 5_400)).toMatchObject({
        ok: true,
        loadedThisTurn: size + 5_400,
      });
    } finally {
      releaseSkillRunBudget(runId);
    }
  });
});

// POSTURE-PROMPT-1: the agent's guidance describes the run being prepared, so the
// port is asked about that run, not only about the agent.
describe('the agent runtime config is read for this run', () => {
  it('passes the run id along with the agent id', async () => {
    const asked: unknown[] = [];
    const result = await prepareAgentTurn({
      turn: turn({ agentRunId: 'runtime-run-7' }),
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async (input) => {
            asked.push(input);
            return { agentId: 'agent-1' };
          },
        },
      }),
      digestLimit: 5,
      runId: 'runtime-run-7',
      now: () => MONDAY_AFTERNOON,
    });
    expect(result.ok).toBe(true);
    expect(asked).toEqual([{ agentId: 'agent-1', runId: 'runtime-run-7' }]);
  });
});
