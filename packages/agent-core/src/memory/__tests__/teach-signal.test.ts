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
