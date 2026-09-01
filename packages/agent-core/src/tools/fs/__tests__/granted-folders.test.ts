// F-GRANT-1: the agent has to be TOLD which folders it may use, or a request
// that names a file without a folder is answered with an invented container
// path and refused out of grant with no card. These cases pin what the model is
// told; `fs-tools.test.ts` pins that the boundary itself is unchanged.

import type { FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import {
  fsWriteDescription,
  grantedFoldersNote,
  MAX_LISTED_GRANTED_FOLDERS,
} from '../granted-folders.js';

const grant = (path: string, write: boolean): FolderGrant => ({
  id: `grant-${path}`,
  agentId: 'agent-1',
  path,
  read: true,
  write,
  grantedAt: '2026-09-01T13:40:23.966Z',
});

describe('grantedFoldersNote', () => {
  it('names each folder with what it admits, shortened against the home directory', () => {
    const note = grantedFoldersNote(
      [grant('/Users/sam/Documents/Worksmith', true), grant('/data/reference', false)],
      '/Users/sam'
    );
    expect(note).toContain('~/Documents/Worksmith (read and write)');
    expect(note).toContain('/data/reference (read only)');
  });

  it('says so when nothing is granted, rather than leaving the model to guess', () => {
    expect(grantedFoldersNote([], '/Users/sam')).toBe(
      'No folder is granted to this agent yet, so every path is refused until someone grants one.'
    );
  });

  it('counts the tail instead of printing an unbounded list', () => {
    const grants = Array.from({ length: MAX_LISTED_GRANTED_FOLDERS + 3 }, (_, index) =>
      grant(`/work/folder-${index}`, true)
    );
    const note = grantedFoldersNote(grants);
    expect(note).toContain('/work/folder-0');
    expect(note).toContain(`/work/folder-${MAX_LISTED_GRANTED_FOLDERS - 1}`);
    expect(note).not.toContain(`/work/folder-${MAX_LISTED_GRANTED_FOLDERS}`);
    expect(note).toContain('and 3 more');
  });
});

describe('fsWriteDescription', () => {
  // The live failure: the prompt named `haiku.md` and no folder, and the only
  // place the granted path could have reached the model was this description.
  it('carries the granted folder, so a file asked for by name alone has somewhere to land', () => {
    const description = fsWriteDescription([grant('/Users/sam/agent-files', true)], '/Users/sam');
    expect(description).toContain('Save a new file');
    expect(description).toContain('~/agent-files (read and write)');
  });

  // A grant path may be 4 096 characters and this description crosses the
  // provider boundary, where OpenAI caps a function description at 1 024.
  // Naming eight long paths would trade "the agent cannot find the folder" for
  // "the provider rejects the whole toolset".
  it('stays inside a provider-legal description even with very long paths', () => {
    const long = `/Users/sam/${'nested-folder/'.repeat(30)}work`;
    const description = fsWriteDescription([grant(long, true), grant(long, true)]);
    expect(description).toContain(long);
    expect(description).toContain('and 1 more');
    expect(description.length).toBeLessThan(1_024);
  });

  // The always-named FIRST folder is no exception: one near-limit path must be
  // middle-elided rather than pushed past the vendor cap, because a vendor 400
  // on the description kills the whole toolset, not just this hint.
  it('elides a single enormous first path instead of blowing the cap', () => {
    const enormous = `/Users/sam/${'deep-directory-name/'.repeat(44)}work`;
    const description = fsWriteDescription([grant(enormous, true)]);
    expect(description.length).toBeLessThan(1_024);
    expect(description).toContain('…');
    expect(description).toContain(enormous.slice(0, 120));
    expect(description).toContain(`${enormous.slice(-120)} (read and write)`);
  });
});
