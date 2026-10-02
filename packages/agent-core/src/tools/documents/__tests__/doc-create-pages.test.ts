// `doc.create` hands the agent a page estimate so it can check a length before
// claiming one (FEATURE-REVIEW-1 J3: "It fits on one page" about a two-page
// file). Proven against fakes: agent-core never builds a document itself.

import type { FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { sanitizePublicModelValue } from '../../../turn-loop/model-step-sanitizer.js';
import type { FileWorkspacePort } from '../../fs/file-workspace-port.js';
import type { DocumentPort } from '../document-port.js';
import { buildDocumentTools } from '../document-tools.js';

const GRANT: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Work',
  read: true,
  write: true,
  grantedAt: '2026-10-02T00:00:00.000Z',
};

const notImplemented = async (): Promise<never> => {
  throw new Error('not used by the create tools');
};

const port = {
  resolveWithinGrant: async (path: string) => (path.startsWith(`${GRANT.path}/`) ? path : null),
  readFile: notImplemented,
  readSnapshot: notImplemented,
  writeFile: notImplemented,
  statFile: notImplemented,
  listDirectory: notImplemented,
  walkFiles: notImplemented,
} as unknown as FileWorkspacePort;

const written = { created: true, bytesWritten: 3678, contentHash: 'hash', previousContents: null };

const documents: DocumentPort = {
  readSheet: notImplemented,
  readDocument: notImplemented,
  readPdfText: notImplemented,
  createDocument: async () => ({ ok: true, value: { ...written, estimatedPages: 2 } }),
  createPdf: async () => ({ ok: true, value: written }),
};

type Executable = {
  readonly description?: string;
  readonly execute: (input: unknown) => Promise<unknown>;
};

const tools = buildDocumentTools({ port, documents, grants: [GRANT] });
const docCreate = tools['doc.create'] as unknown as Executable;
const pdfCreate = tools['pdf.create'] as unknown as Executable;

const agenda = {
  title: 'Thursday Team Meeting Agenda',
  blocks: [{ kind: 'paragraph', text: 'Thursday 8 October, 09:30 – 10:15, meeting room' }],
};

describe('doc.create — page estimate', () => {
  it('returns the estimated page count with the write', async () => {
    const result = await docCreate.execute({ path: '/Users/casey/Work/agenda.docx', ...agenda });
    expect(result).toEqual({
      ok: true,
      path: '/Users/casey/Work/agenda.docx',
      created: true,
      bytesWritten: 3678,
      format: 'docx',
      estimatedPages: 2,
    });
  });

  it('keeps the estimate visible after the transcript sanitizer', async () => {
    const result = await docCreate.execute({ path: '/Users/casey/Work/agenda.docx', ...agenda });
    const sanitized = sanitizePublicModelValue({ output: result }) as {
      output: { estimatedPages?: unknown };
    };
    expect(sanitized.output.estimatedPages).toBe(2);
  });

  it('tells the model to check the estimate before claiming a length', () => {
    expect(docCreate.description).toContain('estimatedPages');
    expect(docCreate.description).toMatch(/before telling the person how long/);
    expect(docCreate.description).toMatch(/shorten or tighten the blocks/);
  });

  it('leaves pdf.create’s result as it was', async () => {
    const result = await pdfCreate.execute({ path: '/Users/casey/Work/agenda.pdf', ...agenda });
    expect(result).not.toHaveProperty('estimatedPages');
    expect(result).toMatchObject({ ok: true, format: 'pdf' });
  });
});
