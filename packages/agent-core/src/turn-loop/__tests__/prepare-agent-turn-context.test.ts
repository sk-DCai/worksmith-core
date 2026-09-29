import { describe, expect, it, vi } from 'vitest';

import { createDefaultPromptBuilder } from '../default-prompt-builder.js';
import { prepareAgentTurn } from '../turn-preparation.js';
import type { RunAgentTurnInput, RunAgentTurnPorts } from '../types.js';

const MODEL_ID = 'test/model';
// A durable-write receipt reporting that this write masked nothing.
const NO_REDACTION_RECEIPT = { redaction: { applied: false, patterns: [] } } as const;

function turn(overrides: Partial<RunAgentTurnInput> = {}): RunAgentTurnInput {
  return {
    agentId: 'agent-1',
    conversationId: 'conv-1',
    inputMessageId: 'input-1',
    prompt: 'hello',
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
    memoryWrite: { upsert: async () => ({ ok: true, value: NO_REDACTION_RECEIPT }) },
    skillContext: { loadAvailableSkillsContext: async () => null },
    agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) },
    designSystem: { loadDesignSystem: async () => null },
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

function prepare(input: { readonly turn?: RunAgentTurnInput; readonly ports?: RunAgentTurnPorts }) {
  return prepareAgentTurn({
    turn: input.turn ?? turn(),
    ports: input.ports ?? ports(),
    digestLimit: 5,
    runId: 'run-1',
    now: () => 0,
  });
}

describe('prepareAgentTurn history scope', () => {
  it('addresses the history port with the turn task and the in-flight run', async () => {
    const loadHistory = vi.fn(async () => []);
    const result = await prepare({
      ports: ports({
        history: { loadHistory, loadInboundAttachments: async () => [] },
      }),
    });

    expect(result.ok).toBe(true);
    expect(loadHistory).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      agentRunId: 'run-1',
    });
  });

  it('places loaded history before the current user message', async () => {
    const result = await prepare({
      ports: ports({
        history: {
          loadHistory: async () => [
            { role: 'user', content: 'first question' },
            { role: 'assistant', content: 'first answer' },
          ],
          loadInboundAttachments: async () => [],
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.history).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
    ]);
  });
});

describe('prepareAgentTurn agent persona', () => {
  it('renders the agent persona into the built instructions', async () => {
    const result = await prepare({
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => ({
            agentId: 'agent-1',
            persona: 'You are a design partner who always answers in haiku.',
          }),
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.instructions).toContain(
      'You are a design partner who always answers in haiku.'
    );
  });

  it('builds instructions without a persona section when the agent has none', async () => {
    const withoutPersona = await prepare({
      ports: ports({ agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1' }) } }),
    });
    const blankPersona = await prepare({
      ports: ports({
        agent: { loadAgentRuntimeConfig: async () => ({ agentId: 'agent-1', persona: '   ' }) },
      }),
    });

    if (!withoutPersona.ok || !blankPersona.ok) throw new Error('preparation failed');
    expect(withoutPersona.value.instructions.length).toBeGreaterThan(0);
    expect(withoutPersona.value.instructions).toEqual(blankPersona.value.instructions);
    expect(withoutPersona.value.instructions).not.toContain('configured this agent');
  });

  it('still prepares the turn when the agent port throws', async () => {
    const result = await prepare({
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent store is down');
          },
        },
      }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.modelId).toBe(MODEL_ID);
  });

  it('keeps the model hint refusal when no model is pinned and the agent has no default', async () => {
    const result = await prepare({
      turn: turn({ modelId: undefined }),
      ports: ports({
        agent: {
          loadAgentRuntimeConfig: async () => {
            throw new Error('agent store is down');
          },
        },
      }),
    });

    expect(result).toEqual({ ok: false, error: expect.objectContaining({ kind: 'validation' }) });
  });
});

// Context consumption stays covered independently of production adapters.

describe('prepareAgentTurn skill context', () => {
  it('carries the skill context section into the built instructions', async () => {
    const result = await prepare({
      ports: ports({
        skillContext: { loadAvailableSkillsContext: async () => 'Skills: pdf-toolkit.' },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.instructions).toContain('Skills: pdf-toolkit.');
  });

  it('addresses the port with the turn scope', async () => {
    const loadAvailableSkillsContext = vi.fn(async () => null);
    await prepare({ ports: ports({ skillContext: { loadAvailableSkillsContext } }) });

    expect(loadAvailableSkillsContext).toHaveBeenCalledWith({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      taskId: 'task-1',
      runId: 'run-1',
      inventory: { tools: [], capabilities: [] },
    });
  });

  it('still prepares the turn when the skill context port throws', async () => {
    const result = await prepare({
      ports: ports({
        skillContext: {
          loadAvailableSkillsContext: async () => {
            throw new Error('skill store is down');
          },
        },
      }),
    });

    expect(result.ok).toBe(true);
  });
});

describe('prepareAgentTurn design system', () => {
  it('carries the design system into the built instructions', async () => {
    const result = await prepare({
      ports: ports({ designSystem: { loadDesignSystem: async () => 'Spacing is a 4px grid.' } }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.instructions).toContain('Spacing is a 4px grid.');
  });

  it('still prepares the turn when the design system port throws', async () => {
    const result = await prepare({
      ports: ports({
        designSystem: {
          loadDesignSystem: async () => {
            throw new Error('design system store is down');
          },
        },
      }),
    });

    expect(result.ok).toBe(true);
  });
});

describe('prepareAgentTurn inbound attachments', () => {
  // L2-3: the turn's volatile block rides last, after every part the person sent.
  const VOLATILE_TAIL = {
    type: 'text',
    text: expect.stringContaining('<WORKSMITH_TURN_CONTEXT>'),
  };
  // Owned bytes, because that is the only way an attachment reaches a model in a
  // local desktop app: there is no file host, and the encoder no longer carries
  // the revsmith-era signed-URL branch that nothing here ever populated.
  const attachment = {
    fileId: 'file-1',
    filename: 'brief.pdf',
    mimeType: 'application/pdf',
    hash: 'sha256:abc',
    data: Uint8Array.from([0x25, 0x50, 0x44, 0x46]),
  };
  const fileCapableTurn = turn({ hasAttachments: true });

  it('carries trusted owned image bytes and bounded text content without a host URL', async () => {
    const ownedPorts = filePorts({
      history: {
        loadHistory: async () => [],
        loadInboundAttachments: async () => [
          {
            fileId: 'image-owned',
            filename: 'diagram.png',
            mimeType: 'image/png',
            hash: 'image-hash',
            signedUrl: '',
            data: Uint8Array.from([1, 2, 3]),
          },
          {
            fileId: 'text-owned',
            filename: 'notes.txt',
            mimeType: 'text/plain',
            hash: 'text-hash',
            signedUrl: '',
            text: 'owned attachment words',
          },
        ],
      },
    });
    const result = await prepare({
      turn: fileCapableTurn,
      ports: {
        ...ownedPorts,
        modelRouting: {
          ...ownedPorts.modelRouting,
          capabilitiesByModelId: { [MODEL_ID]: { image: true, file: true, audio: false } },
        },
      },
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.userContent).toEqual([
      { type: 'text', text: 'hello' },
      expect.objectContaining({ type: 'image', image: Uint8Array.from([1, 2, 3]) }),
      { type: 'text', text: 'Attached file notes.txt:\nowned attachment words' },
      VOLATILE_TAIL,
    ]);
  });

  it('carries a voice transcript as text without requiring native audio support', async () => {
    const result = await prepare({
      turn: fileCapableTurn,
      ports: filePorts({
        history: {
          loadHistory: async () => [],
          loadInboundAttachments: async () => [
            {
              fileId: 'voice-owned',
              filename: 'voice.ogg',
              mimeType: 'audio/ogg',
              hash: 'voice-hash',
              text: 'Voice note transcript:\nPlease ship the report.',
            },
          ],
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.userContent).toEqual([
      { type: 'text', text: 'hello' },
      {
        type: 'text',
        text: 'Attached file voice.ogg:\nVoice note transcript:\nPlease ship the report.',
      },
      VOLATILE_TAIL,
    ]);
  });

  function filePorts(overrides: Partial<RunAgentTurnPorts> = {}): RunAgentTurnPorts {
    const base = ports(overrides);
    return {
      ...base,
      modelRouting: {
        ...base.modelRouting,
        capabilitiesByModelId: { [MODEL_ID]: { image: false, file: true, audio: false } },
      },
    };
  }

  it('carries a loaded attachment into the current user message', async () => {
    const result = await prepare({
      turn: fileCapableTurn,
      ports: filePorts({
        history: { loadHistory: async () => [], loadInboundAttachments: async () => [attachment] },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.userContent).toEqual([
      { type: 'text', text: 'hello' },
      expect.objectContaining({ type: 'file', filename: 'brief.pdf' }),
      VOLATILE_TAIL,
    ]);
  });

  it('discloses an attachment the model cannot ingest instead of dropping it', async () => {
    const result = await prepare({
      turn: fileCapableTurn,
      ports: ports({
        history: { loadHistory: async () => [], loadInboundAttachments: async () => [attachment] },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.userContent).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'text', text: 'A file is attached: brief.pdf (fileId: file-1).' },
      VOLATILE_TAIL,
    ]);
  });

  /**
   * An attachment can arrive with NO content: the manifest row survives, but the
   * bytes behind it did not load. One malformed attachment must cost the
   * attachment, never the turn.
   *
   * The already-shipped degradation for an attachment the model cannot ingest
   * is the right answer here too: the model is TOLD a file was attached and
   * that it does not have the bytes, which is both true and visible, rather
   * than the turn dying or the file vanishing unmentioned.
   */
  it('discloses an attachment with no loaded bytes instead of failing the run', async () => {
    const result = await prepare({
      turn: fileCapableTurn,
      ports: filePorts({
        history: {
          loadHistory: async () => [],
          loadInboundAttachments: async () => [{ ...attachment, data: undefined }],
        },
      }),
    });

    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.userContent).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'text', text: 'A file is attached: brief.pdf (fileId: file-1).' },
      VOLATILE_TAIL,
    ]);
  });

  it('refuses the turn when the attachment port fails, rather than answering without the file', async () => {
    // Deliberately NOT best-effort, unlike every other context port. A user who
    // attached a document and got an answer that silently ignored it is worse
    // off than one who got a failure: the answer would look informed and not be.
    const result = await prepare({
      turn: fileCapableTurn,
      ports: filePorts({
        history: {
          loadHistory: async () => [],
          loadInboundAttachments: async () => {
            throw new Error('attachment store is down');
          },
        },
      }),
    });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({ kind: 'history_unavailable' }),
    });
  });
});

describe('default prompt builder persona fragment', () => {
  const build = (agentPersona: string | null) =>
    createDefaultPromptBuilder().build({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      userPrompt: 'hi',
      digestSnippets: [],
      designSystem: null,
      skillContextSection: null,
      agentPersona,
      nowMs: Date.parse('2026-09-14T15:32:00Z'),
      timeZone: 'Europe/London',
    });

  it('includes the persona text', () => {
    expect(build('Always reply in French.')).toContain('Always reply in French.');
  });

  it('bounds an oversized persona', () => {
    const prompt = build('x'.repeat(10_000));
    expect(prompt).toContain('x'.repeat(2_000));
    expect(prompt).not.toContain('x'.repeat(2_001));
  });

  it('omits the section entirely for a null persona', () => {
    expect(build(null)).not.toContain('configured this agent');
  });
});

describe('verified first-party instruction context', () => {
  const context = {
    kind: 'verified-first-party' as const,
    skills: [
      {
        id: 'worksmith:planning',
        version: '1.0.0',
        contentHash: `sha256:${'a'.repeat(64)}`,
        body: `${'Complete guidance. '.repeat(240)}FINAL WORKFLOW STEP`,
      },
    ],
  };

  // L2-3: complete bodies are per-turn context, so they ride the volatile block
  // and stay out of both the cached stable block and the capability epoch.
  it('carries a complete body beyond the legacy budget in the turn’s volatile block', async () => {
    const result = await prepare({
      ports: ports({ skillContext: { loadAvailableSkillsContext: async () => context } }),
    });
    if (!result.ok) throw new Error('preparation failed');
    const userText = JSON.stringify(result.value.userContent);
    expect(userText).toContain('FINAL WORKFLOW STEP');
    expect(userText).toContain('worksmith:planning');
    expect(userText).toContain(context.skills[0]?.contentHash);
    expect(userText).toContain('VERIFIED_FIRST_PARTY_SKILLS');
    expect(result.value.instructions).not.toContain('FINAL WORKFLOW STEP');
    expect(result.value.instructions).not.toContain('UNTRUSTED_SKILL_CONTEXT');
    expect(result.value.capabilitySurface.skillIndex).toBeNull();
  });

  it('builds the actual tools once before reading context and keeps non-enumerable capability metadata', async () => {
    const { attachGatedToolMetadata } = await import('../../tools/tool-metadata.js');
    const { tool } = await import('ai');
    const { z } = await import('zod');
    const order: string[] = [];
    const definition = attachGatedToolMetadata(
      tool({ inputSchema: z.object({}), execute: async () => 'done' }),
      {
        permissionKey: 'fs.read',
        riskProfile: 'low',
        summarize: () => ({ question: 'Read?', redactedArgs: {}, riskProfile: 'low' }),
      }
    );
    const buildTools = vi.fn(async () => {
      order.push('tools');
      return { 'sheet.read': definition };
    });
    const loadAvailableSkillsContext = vi.fn(async () => {
      order.push('skills');
      return context;
    });
    const result = await prepare({
      ports: ports({ toolRegistry: { buildTools }, skillContext: { loadAvailableSkillsContext } }),
    });
    expect(result.ok).toBe(true);
    expect(buildTools).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['tools', 'skills']);
    expect(loadAvailableSkillsContext).toHaveBeenCalledWith(
      expect.objectContaining({ inventory: { tools: ['sheet.read'], capabilities: ['fs.read'] } })
    );
    if (result.ok) expect(Object.keys(result.value.tools)).toEqual(['sheet.read']);
  });

  // OUTPUTS-GRANT-1: the folder note is checked against the live grant boundary,
  // which is async, so the turn must await it rather than carry a Promise.
  it('awaits an async tool turn-context note into the turn context', async () => {
    const { attachGatedToolMetadata } = await import('../../tools/tool-metadata.js');
    const { tool } = await import('ai');
    const { z } = await import('zod');
    const definition = attachGatedToolMetadata(
      tool({ inputSchema: z.object({}), execute: async () => 'done' }),
      {
        permissionKey: 'fs.write',
        riskProfile: 'medium',
        summarize: () => ({ question: 'Write?', redactedArgs: {}, riskProfile: 'medium' }),
        turnContext: async () => 'Folders this agent may use: ~/Bakery (read and write).',
      }
    );
    const result = await prepare({
      ports: ports({ toolRegistry: { buildTools: async () => ({ 'fs.write': definition }) } }),
    });
    if (!result.ok) throw new Error('preparation failed');
    expect(JSON.stringify(result.value.userContent)).toContain(
      'Folders this agent may use: ~/Bakery (read and write).'
    );
  });

  it('does not read instruction context when tool initialization fails', async () => {
    const loadAvailableSkillsContext = vi.fn(async () => context);
    const result = await prepare({
      ports: ports({
        toolRegistry: {
          buildTools: async () => {
            throw new Error('registry unavailable');
          },
        },
        skillContext: { loadAvailableSkillsContext },
      }),
    });
    expect(result.ok).toBe(false);
    expect(loadAvailableSkillsContext).not.toHaveBeenCalled();
  });

  it('rejects oversized typed packets whole instead of truncating their guidance', async () => {
    const result = await prepare({
      ports: ports({
        skillContext: {
          loadAvailableSkillsContext: async () => ({
            ...context,
            skills: context.skills.map((skill) => ({ ...skill, body: 'too large'.repeat(1000) })),
          }),
        },
      }),
    });
    if (!result.ok) throw new Error('preparation failed');
    expect(result.value.instructions).not.toContain('VERIFIED_FIRST_PARTY_SKILLS');
    expect(result.value.capabilitySurface.skillIndex).toBeNull();
  });
});
