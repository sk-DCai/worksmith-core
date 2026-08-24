import type { FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { DocumentPort } from '../../documents/document-port.js';
import { buildDocumentTools } from '../../documents/document-tools.js';
import type { FileWorkspacePort } from '../file-workspace-port.js';
import { buildFsTools } from '../fs-tools.js';
import type { SpreadsheetAuthorPort } from '../spreadsheet-author-port.js';

/**
 * EVERY GATED TOOL'S INPUT SCHEMA IS A PLAIN `ZodObject`.
 *
 * This test exists because the alternative cost an afternoon. Adding a
 * `.refine()` to `fs.write_sheet`'s input — to express "give `rows` or `sheets`,
 * not both" — turns a `ZodObject` into a `ZodEffects`, and a tool input schema
 * that is not a plain object breaks this runtime's tool-set construction. The
 * symptom was not a type error, not a failing unit test, and not an error
 * message naming a schema: it was the LIVE W3 permission-gate vertical timing
 * out after its first approval, thirty seconds into an Electron integration run.
 * Every other suite was green.
 *
 * So the constraint is pinned where it is cheap to check. Cross-field rules go
 * in `execute` and answer with an authored `SafeToolError`, which is also what
 * the model can actually act on — a schema rejection gives it an opaque
 * validation failure and no next move.
 */

const grant: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Work',
  read: true,
  write: true,
  grantedAt: '2026-08-24T00:00:00.000Z',
};

const notImplemented = async (): Promise<never> => {
  throw new Error('not called by this test');
};

const port = {
  resolveWithinGrant: async () => null,
  readFile: notImplemented,
  readSnapshot: notImplemented,
  writeFile: notImplemented,
  statFile: notImplemented,
  listDirectory: notImplemented,
  walkFiles: notImplemented,
} as unknown as FileWorkspacePort;

const spreadsheetAuthor = { writeXlsx: notImplemented } as unknown as SpreadsheetAuthorPort;
const documents = {
  readSheet: notImplemented,
  readDocument: notImplemented,
  readPdfText: notImplemented,
  createDocument: notImplemented,
  createPdf: notImplemented,
} as unknown as DocumentPort;

describe('gated tool input schemas', () => {
  it('are plain objects, never wrapped in effects', () => {
    const tools = {
      ...buildFsTools({ port, grants: [grant], spreadsheetAuthor }),
      ...buildDocumentTools({ port, grants: [grant], documents }),
    };
    const names = Object.keys(tools);
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) {
      const schema = (tools[name] as { inputSchema?: unknown }).inputSchema;
      expect(
        schema instanceof z.ZodObject,
        `${name}'s inputSchema must be a ZodObject; a refine/transform breaks tool-set construction`
      ).toBe(true);
    }
  });
});
