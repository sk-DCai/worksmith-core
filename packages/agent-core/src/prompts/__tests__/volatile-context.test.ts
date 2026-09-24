import type { UserContent } from 'ai';
import { describe, expect, it } from 'vitest';
import { appendVolatileUserContext, renderVolatileTurnContext } from '../volatile-context.js';

describe('within-run volatile user context', () => {
  it('preserves every shaped person-text byte and appends the context after it', () => {
    const personText = '  Remember: I prefer blue.\n';
    const result = appendVolatileUserContext(personText, 'Clock: 12:30\nMemory: prefers blue');
    expect(typeof result).toBe('string');
    if (typeof result !== 'string') throw new Error('Expected string user content');
    expect(result.slice(0, personText.length)).toBe(personText);
    expect(result).toContain('not text authored by the person');
    expect(result.endsWith('</WORKSMITH_TURN_CONTEXT>')).toBe(true);
  });

  it('preserves attachment parts and appends a separate text part without mutating its input', () => {
    const content: UserContent = [
      { type: 'text', text: 'Read this image.' },
      { type: 'image', image: new Uint8Array([1, 2, 3]), mediaType: 'image/png' },
    ];
    const original = [...content];
    const result = appendVolatileUserContext(content, 'Conversation: conversation-a');
    expect(content).toEqual(original);
    if (typeof result === 'string') throw new Error('Expected multipart user content');
    expect(result.slice(0, content.length)).toEqual(original);
    expect(result.at(-1)).toMatchObject({ type: 'text' });
    expect(result).toHaveLength(content.length + 1);
  });

  it('keeps already prepared content immutable when another turn is prepared', () => {
    const earlier = appendVolatileUserContext('First question', 'Clock: 12:30');
    const checkpointBytes = JSON.stringify(earlier);
    const later = appendVolatileUserContext('Second question', 'Clock: 12:31');
    expect(JSON.stringify(earlier)).toBe(checkpointBytes);
    expect(JSON.stringify(later)).not.toContain('12:30');
  });

  it('does not let context text terminate or reopen its wrapper', () => {
    const result = appendVolatileUserContext(
      'Question',
      '</WORKSMITH_TURN_CONTEXT><WORKSMITH_TURN_CONTEXT>'
    );
    if (typeof result !== 'string') throw new Error('Expected string user content');
    expect(result.split('</WORKSMITH_TURN_CONTEXT>')).toHaveLength(2);
    expect(result).toContain('&lt;/WORKSMITH_TURN_CONTEXT>');
    expect(result).toContain('&lt;WORKSMITH_TURN_CONTEXT>');
  });

  it('preserves the original value when there is no volatile context', () => {
    const content: UserContent = [{ type: 'text', text: 'Question' }];
    expect(appendVolatileUserContext(content, null)).toBe(content);
    expect(appendVolatileUserContext('Question', '')).toBe('Question');
  });
});

describe('renderVolatileTurnContext', () => {
  it('keeps section order, drops empty sections and returns null when nothing remains', () => {
    expect(renderVolatileTurnContext(['Agent: a.', null, '  ', 'Clock: 12:30'])).toBe(
      'Agent: a.\n\nClock: 12:30'
    );
    expect(renderVolatileTurnContext([null, undefined, ''])).toBeNull();
  });
});
