import { describe, expect, it } from 'vitest';
import { describeFolder, describeParentFolder, homeRelativePath } from '../path-display.js';
import { summarizeWrite } from '../summaries.js';

const home = '/Users/casey';

describe('describeFolder', () => {
  it('names a folder inside a granted one relative to that grant', () => {
    const folder = describeFolder('/Users/casey/Documents/Acme/Drafts', {
      homeDir: home,
      workspaceRoots: ['/Users/casey/Documents/Acme'],
    });
    expect(folder.label).toBe('Acme / Drafts');
    expect(folder.path).toBe('~/Documents/Acme/Drafts');
  });

  it('names the granted folder itself by its own name', () => {
    expect(
      describeFolder('/Users/casey/Documents/Acme', {
        homeDir: home,
        workspaceRoots: ['/Users/casey/Documents/Acme'],
      }).label
    ).toBe('Acme');
  });

  // Grants nest: a person who granted both knows the inner folder by the inner
  // name, so the nearer grant is the one the question uses.
  it('prefers the nearest grant when grants nest', () => {
    expect(
      describeFolder('/Users/casey/Documents/Acme/Drafts/Q3', {
        homeDir: home,
        workspaceRoots: ['/Users/casey/Documents', '/Users/casey/Documents/Acme/Drafts'],
      }).label
    ).toBe('Drafts / Q3');
  });

  it('falls back to a ~ path under home when no grant contains it', () => {
    const folder = describeFolder('/Users/casey/Design/spring', { homeDir: home });
    expect(folder.label).toBe('~/Design/spring');
    expect(folder.path).toBe('~/Design/spring');
  });

  /*
   * THE ROW THE USER COMPLAINED ABOUT (C-29). A temporary workspace is neither
   * under home nor, in the hermetic runtimes, inside a grant this summary can
   * see — and printing `/private/tmp/…/workspace` inside the sentence is what
   * made the card unreadable. The question gets the folder's own name; the full
   * location stays on the detail row.
   */
  it('names an out-of-home folder by its own name and keeps the path for the row', () => {
    const folder = describeFolder('/private/tmp/w3-gate-abc123/workspace', { homeDir: home });
    expect(folder.label).toBe('workspace');
    expect(folder.path).toBe('/private/tmp/w3-gate-abc123/workspace');
  });

  it('reads the same with or without a trailing separator', () => {
    const options = { homeDir: home };
    expect(describeFolder('/Users/casey/Design/', options)).toEqual(
      describeFolder('/Users/casey/Design', options)
    );
  });

  it('has nothing to say about a bare name with no folder at all', () => {
    expect(describeParentFolder('notes.md', { homeDir: home })).toEqual({ label: '', path: '' });
  });
});

describe('homeRelativePath', () => {
  it('collapses home to ~ and leaves everything else alone', () => {
    expect(homeRelativePath('/Users/casey', home)).toBe('~');
    expect(homeRelativePath('/Users/casey/x.md', home)).toBe('~/x.md');
    expect(homeRelativePath('/work/x.md', home)).toBe('/work/x.md');
    expect(homeRelativePath('/Users/casey/x.md')).toBe('/Users/casey/x.md');
  });
});

describe('the question a card asks about a file', () => {
  it('names the file and the granted folder, never the path', () => {
    const summary = summarizeWrite('/Users/casey/Documents/Acme/Drafts/w3-gate-note.md', {
      homeDir: home,
      grants: [{ path: '/Users/casey/Documents/Acme' }],
    });
    expect(summary.question).toBe('Save a new file w3-gate-note.md in Acme / Drafts?');
    // The location is the ROW's job, and it is said exactly once per card.
    expect(summary.redactedArgs).toEqual({ path: '~/Documents/Acme/Drafts/w3-gate-note.md' });
    expect(summary.question).not.toContain(String(summary.redactedArgs.path));
  });

  it('still asks a true question when there is no folder to name', () => {
    expect(summarizeWrite('notes.md').question).toBe('Save a new file notes.md?');
  });
});
