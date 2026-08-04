import { describe, expect, it } from 'vitest';

import { extractTeachCandidates } from '../teach-signal.js';

describe('extractTeachCandidates', () => {
  it('extracts explicit Remember: facts', () => {
    const candidates = extractTeachCandidates('Remember: the fiscal year starts in July');
    expect(candidates).toEqual([{ content: 'the fiscal year starts in July', correction: false }]);
  });

  it('extracts multiple Remember lines preserving order', () => {
    const prompt = ['Remember: Alice runs sales', 'noise', 'Remember: Bob runs support'].join('\n');
    expect(extractTeachCandidates(prompt).map((c) => c.content)).toEqual([
      'Alice runs sales',
      'Bob runs support',
    ]);
  });

  it('extracts correction openers with the correction flag', () => {
    expect(extractTeachCandidates('Correction: the office is in Berlin')).toEqual([
      { content: 'the office is in Berlin', correction: true },
    ]);
    expect(extractTeachCandidates('Actually, we ship on Fridays')).toEqual([
      { content: 'we ship on Fridays', correction: true },
    ]);
    expect(extractTeachCandidates('No longer using the old vendor')).toEqual([
      { content: 'using the old vendor', correction: true },
    ]);
  });

  it('ignores prose without a teach marker', () => {
    expect(extractTeachCandidates('what is the weather today?')).toEqual([]);
    expect(extractTeachCandidates('I would never actually do that mid sentence')).toEqual([]);
  });

  describe('natural imperative teach phrasing', () => {
    const contents = (prompt: string): readonly string[] =>
      extractTeachCandidates(prompt).map((candidate) => candidate.content);

    it.each([
      ['remember that my favorite color is teal', 'my favorite color is teal'],
      ['Remember my favorite color is teal', 'my favorite color is teal'],
      ['remember, my favorite color is teal', 'my favorite color is teal'],
      ['please remember my favorite color is teal', 'my favorite color is teal'],
      ['E2E-live: remember that my favorite color is teal', 'my favorite color is teal'],
      ['Hi, remember that Alice runs sales.', 'Alice runs sales'],
      ["don't forget the office is in Berlin", 'the office is in Berlin'],
      ['Do not forget that we ship on Fridays!', 'we ship on Fridays'],
      ['Also, please remember about the Net 30 terms', 'the Net 30 terms'],
    ])('extracts %j', (prompt, expected) => {
      expect(extractTeachCandidates(prompt)).toEqual([{ content: expected, correction: false }]);
    });

    it.each([
      'I remember when we shipped v1',
      'Do you remember my favorite color?',
      'Can you remember that my favorite color is teal?',
      'The agent will remember that setting',
      "I don't remember what you said",
      'remember to buy milk',
      "don't forget to call Alice",
      'Please remind me to remember that thing',
    ])('ignores %j', (prompt) => {
      expect(extractTeachCandidates(prompt)).toEqual([]);
    });

    it('does not double-promote the same fact taught twice', () => {
      const prompt = [
        'Remember: the office is in Berlin.',
        'remember that the office is in Berlin',
      ].join('\n');
      // The canonical spelling is first-seen, so it is the one kept.
      expect(contents(prompt)).toEqual(['the office is in Berlin.']);
    });

    it('keeps a natural correction flagged as a correction', () => {
      const prompt = 'Actually, remember that the office is in Berlin';
      expect(extractTeachCandidates(prompt)).toEqual([
        { content: 'the office is in Berlin', correction: true },
      ]);
    });
  });

  it('de-duplicates by content, correction winning over plain remember', () => {
    const prompt = [
      'Remember: the office is in Berlin',
      'Correction: the office is in Berlin',
    ].join('\n');
    const candidates = extractTeachCandidates(prompt);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({ content: 'the office is in Berlin', correction: true });
  });
});
