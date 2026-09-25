import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { relayedMessage } from '../relayed-messages.js';
import { routedDispatch } from '../routing-directive.js';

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
