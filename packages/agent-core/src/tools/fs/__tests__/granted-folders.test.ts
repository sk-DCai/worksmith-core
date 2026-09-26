// F-GRANT-1: the agent has to be TOLD which folders it may use, or a request
// that names a file without a folder is answered with an invented container
// path and refused out of grant with no card. These cases pin what the model is
// told; `fs-tools.test.ts` pins that the boundary itself is unchanged.

import type { FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import {
  FS_WRITE_DESCRIPTION,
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

  it('leaves out a folder the person turned off (S-10)', () => {
    const note = grantedFoldersNote([
      grant('/data/reference', false),
      { ...grant('/data/private', false), read: false },
    ]);
    expect(note).toContain('/data/reference (read only)');
    expect(note).not.toContain('/data/private');
    expect(grantedFoldersNote([{ ...grant('/data/private', false), read: false }])).toContain(
      'No folder is granted'
    );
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

describe('FS_WRITE_DESCRIPTION', () => {
  // L2-3: live grants in a tool description broke the cached prompt prefix on
  // every grant change, so the description is fixed and points at the turn's
  // context, where `grantedFoldersNote` now carries the folders.
  it('is fixed text that points the model at the turn context', () => {
    expect(FS_WRITE_DESCRIPTION).toContain('Save a new file');
    expect(FS_WRITE_DESCRIPTION).toContain('Worksmith context for this turn');
    expect(FS_WRITE_DESCRIPTION).not.toContain('~/');
  });

  // A grant path may be 4 096 characters. The note no longer crosses the
  // provider's 1 024-character description cap, but it is still bounded so one
  // unusual agent cannot crowd the turn context.
  it('keeps the folder note bounded even with very long paths', () => {
    const long = `/Users/sam/${'nested-folder/'.repeat(30)}work`;
    const note = grantedFoldersNote([grant(long, true), grant(long, true)]);
    expect(note).toContain(long);
    expect(note).toContain('and 1 more');
    expect(note.length).toBeLessThan(1_024);
  });

  it('elides a single enormous first path', () => {
    const enormous = `/Users/sam/${'deep-directory-name/'.repeat(44)}work`;
    const note = grantedFoldersNote([grant(enormous, true)]);
    expect(note.length).toBeLessThan(1_024);
    expect(note).toContain('…');
    expect(note).toContain(enormous.slice(0, 120));
    expect(note).toContain(`${enormous.slice(-120)} (read and write)`);
  });
});
