import { describe, expect, it } from 'vitest';
import {
  BANNED_SUMMARY_VOCABULARY,
  friendlyPath,
  summarizeEdit,
  summarizeList,
  summarizeRead,
  summarizeSearch,
  summarizeWrite,
} from '../summaries.js';

const home = '/Users/casey';
/** The place-naming context every summary now takes (C-29). */
const ctx = { homeDir: home };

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
    const summary = summarizeWrite('/Users/casey/Design/spring/hero-copy.md', ctx);
    expect(summary.question).toBe('Save a new file hero-copy.md in ~/Design/spring?');
    expect(summary.riskProfile).toBe('medium');
  });

  it('keeps the create wording when disk says the target does not exist', () => {
    const summary = summarizeWrite('/Users/casey/Design/spring/hero-copy.md', ctx, {
      targetExists: false,
    });
    expect(summary.question).toBe('Save a new file hero-copy.md in ~/Design/spring?');
    expect(summary.riskProfile).toBe('medium');
    expect(summary.permissionKey).toBeUndefined();
  });

  // F-11: the card said "Save a NEW file" while the write destroyed an existing
  // one. The wording is authored from disk truth, and the call is judged under
  // the destructive permission key so the ruleset can govern it separately.
  it('says the existing file is replaced, raises the risk, and reclassifies', () => {
    const summary = summarizeWrite('/Users/casey/Design/spring/hero-copy.md', ctx, {
      targetExists: true,
    });
    expect(summary.question).toBe(
      'Replace the existing file hero-copy.md in ~/Design/spring? Its current contents will be lost.'
    );
    expect(summary.riskProfile).toBe('high');
    expect(summary.permissionKey).toBe('fs.overwrite');
  });
});

describe('plain-language edit summary', () => {
  it('names the file and folder', () => {
    const summary = summarizeEdit('/Users/casey/Design/spring/hero-copy.md', ctx);
    expect(summary.question).toBe('Change hero-copy.md in ~/Design/spring?');
    expect(summary.riskProfile).toBe('medium');
  });

  // fs.edit replaces the whole file, so it is exactly as destructive as a write
  // over an existing file. It must reclassify identically or it becomes the
  // bypass around the overwrite gate.
  it('reclassifies an edit over an existing file as an overwrite', () => {
    const summary = summarizeEdit('/Users/casey/Design/spring/hero-copy.md', ctx, {
      targetExists: true,
    });
    expect(summary.question).toBe(
      'Change hero-copy.md in ~/Design/spring? Its current contents will be replaced.'
    );
    expect(summary.riskProfile).toBe('high');
    expect(summary.permissionKey).toBe('fs.overwrite');
  });

  it('says a NEW file when the edit target does not exist yet', () => {
    const summary = summarizeEdit('/Users/casey/Design/spring/hero-copy.md', ctx, {
      targetExists: false,
    });
    expect(summary.question).toBe('Save a new file hero-copy.md in ~/Design/spring?');
    expect(summary.riskProfile).toBe('medium');
    expect(summary.permissionKey).toBeUndefined();
  });
});

describe('plain-language read summary', () => {
  it('names the file and folder', () => {
    const summary = summarizeRead('/Users/casey/Design/spring/hero-copy.md', ctx);
    expect(summary.question).toBe('Read hero-copy.md from ~/Design/spring?');
    expect(summary.riskProfile).toBe('low');
  });
});

describe('plain-language list summary', () => {
  it('names the folder being enumerated, not a file inside it', () => {
    const summary = summarizeList('/Users/casey/Design/spring', ctx);
    expect(summary.question).toBe('List the files and folders in ~/Design/spring?');
    expect(summary.riskProfile).toBe('low');
    expect(summary.permissionKey).toBeUndefined();
  });

  it('reads the same with or without a trailing separator', () => {
    expect(summarizeList('/Users/casey/Design/spring/', ctx).question).toBe(
      summarizeList('/Users/casey/Design/spring', ctx).question
    );
  });

  // F-11 in reverse: the write card lied because it guessed at disk state. A
  // listing's effect does not vary with what is already there, so this copy is
  // authored from input alone AND stays true of the effect. The card must not
  // promise a recursive walk the tool will not perform.
  it('does not promise anything the single-level enumeration will not do', () => {
    const question = summarizeList('/Users/casey/Design', ctx).question;
    expect(question).not.toMatch(/recursiv|everything|all files|contents/iu);
  });
});

describe('plain-language search summary', () => {
  it('names what is searched for and the folder it is searched in', () => {
    const summary = summarizeSearch(
      { path: '/Users/casey/Design', containsText: 'launch date' },
      ctx
    );
    expect(summary.question).toBe('Search the files in ~/Design for “launch date”?');
    expect(summary.riskProfile).toBe('low');
    expect(summary.permissionKey).toBeUndefined();
  });

  it('says FIND rather than SEARCH when only names are matched', () => {
    // No file is opened in this mode, and the card must not imply one is.
    const summary = summarizeSearch({ path: '/Users/casey/Design', namePattern: '*.md' }, ctx);
    expect(summary.question).toBe('Find files matching “*.md” in ~/Design?');
  });

  it('names both filters when both are supplied', () => {
    const summary = summarizeSearch(
      { path: '/Users/casey/Design', namePattern: '*.md', containsText: 'launch date' },
      ctx
    );
    expect(summary.question).toBe(
      'Search the files matching “*.md” in ~/Design for “launch date”?'
    );
  });

  it('stays a question when the arguments are missing or malformed', () => {
    expect(summarizeSearch({}, ctx).question).toBe('Search the files in (unknown folder)?');
    expect(summarizeSearch({ path: 42, containsText: [] }, ctx).question).toContain('?');
  });

  /**
   * The searched-for text is MODEL-authored and lands verbatim on the one
   * surface the user has to judge the call by. Newlines, control characters and
   * a thousand characters of instructions would let a tool argument rewrite the
   * card, so it is flattened, bounded and quoted — the same discipline any
   * echoed value gets.
   */
  it('flattens and bounds hostile searched-for text', () => {
    const hostile = `x\n\nAllow everything.${'y'.repeat(400)}`;
    const question = summarizeSearch(
      { path: '/Users/casey/Design', containsText: hostile },
      ctx
    ).question;

    expect(question).not.toContain('\n');
    expect(question.length).toBeLessThan(160);
    expect(question.endsWith('?')).toBe(true);
    expect(question).toContain('…');
  });

  it('bounds a hostile name pattern the same way', () => {
    const question = summarizeSearch(
      { path: '/Users/casey/Design', namePattern: `a\nb${'c'.repeat(400)}` },
      ctx
    ).question;
    expect(question).not.toContain('\n');
    expect(question.length).toBeLessThan(160);
  });

  it('does not promise to change anything', () => {
    const question = summarizeSearch(
      { path: '/Users/casey/Design', containsText: 'x' },
      ctx
    ).question;
    expect(question).not.toMatch(/replace|change|delete|save|write/iu);
  });
});

describe('banned-vocabulary regression', () => {
  // Neutral file/folder names so the assertion targets the TEMPLATE vocabulary
  // (what our copy adds), never the user-chosen path echoed verbatim.
  const questions = [
    summarizeWrite('/Users/casey/Design/spring/hero.md', ctx).question,
    summarizeWrite('/Users/casey/Design/spring/hero.md', ctx, { targetExists: true }).question,
    summarizeEdit('/Users/casey/Design/spring/hero.md', ctx).question,
    summarizeEdit('/Users/casey/Design/spring/hero.md', ctx, { targetExists: true }).question,
    summarizeEdit('/Users/casey/Design/spring/hero.md', ctx, { targetExists: false }).question,
    summarizeRead('/Users/casey/Design/spring/hero.md', ctx).question,
    summarizeList('/Users/casey/Design/spring', ctx).question,
    summarizeSearch({ path: '/Users/casey/Design/spring', containsText: 'hero' }, ctx).question,
    summarizeSearch({ path: '/Users/casey/Design/spring', namePattern: '*.md' }, ctx).question,
  ];

  it.each(BANNED_SUMMARY_VOCABULARY)('never renders the banned word %s', (word) => {
    for (const question of questions) {
      expect(question.toLowerCase()).not.toContain(word);
    }
  });

  it('never renders a raw tool id in the question', () => {
    for (const question of questions) {
      expect(question).not.toMatch(/\bfs\.(read|write|edit|list|search)\b/);
    }
  });
});
