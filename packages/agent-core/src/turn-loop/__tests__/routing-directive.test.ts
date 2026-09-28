import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { relayedMessage } from '../relayed-messages.js';
import { forcedToolChoice, routedDispatch } from '../routing-directive.js';

/**
 * L1-1's routing directive applies to the person's own composer message. A
 * message the main chat relayed (L1-4) is never that message: when it is the
 * newest user message, the dispatch carries neither the hint nor a forced tool.
 */
const turn = { routingHint: 'Start a task agent for this.', firstStepTool: 'start_task' };
const person: ModelMessage = { role: 'user', content: 'Build the quarterly workbook.' };

describe('routedDispatch', () => {
  it('routes the person’s newest message on the first step', () => {
    const dispatch = routedDispatch(turn, { messages: [person], steps: [] }, false);
    expect(dispatch.forcedToolName).toBe('start_task');
    expect(JSON.stringify(dispatch.messages)).toContain('Start a task agent for this.');
  });

  it('skips when the newest user message is one the main chat relayed', () => {
    const messages = [person, relayedMessage('Also add a summary sheet.')];
    const dispatch = routedDispatch(turn, { messages, steps: [] }, false);
    expect(dispatch).toEqual({ messages });
  });
});

/**
 * M-1: some models (Claude Opus 5.5) answer a forced tool choice with a 400. On
 * those the first step runs on `auto`; the routing hint, which names the tool,
 * still steers it. Forcing-capable models keep the forced choice.
 */
describe('forcedToolChoice', () => {
  const forced = { forcedToolName: 'start_task', activeTools: ['start_task', 'fs.read'] };

  it('forces the tool on a model that accepts a forced choice', () => {
    expect(
      forcedToolChoice({
        ...forced,
        provider: { providerId: 'bedrock', modelId: 'us.openai.gpt-6-sol' },
      })
    ).toEqual({ toolChoice: { type: 'tool', toolName: 'start_task' } });
  });

  it('uses auto on a model that rejects a forced choice', () => {
    expect(
      forcedToolChoice({
        ...forced,
        provider: { providerId: 'bedrock', modelId: 'global.anthropic.claude-opus-5-5' },
      })
    ).toEqual({ toolChoice: 'auto' });
  });

  it('adds nothing when no tool is forced', () => {
    expect(
      forcedToolChoice({
        activeTools: ['start_task'],
        provider: { providerId: 'bedrock', modelId: 'global.anthropic.claude-opus-5-5' },
      })
    ).toEqual({});
  });
});
