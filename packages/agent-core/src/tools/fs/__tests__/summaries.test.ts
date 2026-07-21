import { describe, expect, it } from 'vitest';
import {
  BANNED_SUMMARY_VOCABULARY,
  friendlyPath,
  summarizeEdit,
  summarizeRead,
  summarizeWrite,
} from '../summaries.js';

const home = '/Users/casey';

describe('friendlyPath', () => {
  it('shortens a home-relative path to ~', () => {
    expect(friendlyPath('/Users/casey/Design/spring/hero.md', home)).toBe(
      '~/Design/spring/hero.md'
    );
  });

  it('leaves paths outside home untouched', () => {
    expect(friendlyPath('/work/shared/plan.md', home)).toBe('/work/shared/plan.md');
  });

  it('passes through when no home is provided', () => {
    expect(friendlyPath('/Users/casey/x.md')).toBe('/Users/casey/x.md');
  });
});

describe('plain-language write summary', () => {
  it('names the file and folder', () => {
    const summary = summarizeWrite('/Users/casey/Design/spring/hero-copy.md', home);
    expect(summary.question).toBe('Save a new file hero-copy.md in ~/Design/spring/?');
    expect(summary.riskProfile).toBe('medium');
  });
});

describe('plain-language edit summary', () => {
  it('names the file and folder', () => {
    const summary = summarizeEdit('/Users/casey/Design/spring/hero-copy.md', home);
    expect(summary.question).toBe('Change hero-copy.md in ~/Design/spring/?');
    expect(summary.riskProfile).toBe('medium');
  });
});

describe('plain-language read summary', () => {
  it('names the file and folder', () => {
    const summary = summarizeRead('/Users/casey/Design/spring/hero-copy.md', home);
    expect(summary.question).toBe('Read hero-copy.md from ~/Design/spring/?');
    expect(summary.riskProfile).toBe('low');
  });
});

describe('banned-vocabulary regression', () => {
  // Neutral file/folder names so the assertion targets the TEMPLATE vocabulary
  // (what our copy adds), never the user-chosen path echoed verbatim.
  const questions = [
    summarizeWrite('/Users/casey/Design/spring/hero.md', home).question,
    summarizeEdit('/Users/casey/Design/spring/hero.md', home).question,
    summarizeRead('/Users/casey/Design/spring/hero.md', home).question,
  ];

  it.each(BANNED_SUMMARY_VOCABULARY)('never renders the banned word %s', (word) => {
    for (const question of questions) {
      expect(question.toLowerCase()).not.toContain(word);
    }
  });

  it('never renders a raw tool id in the question', () => {
    for (const question of questions) {
      expect(question).not.toMatch(/\bfs\.(read|write|edit)\b/);
    }
  });
});
