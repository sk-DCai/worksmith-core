// TOOL-ERRORS-3: a refused path is out_of_grant unless the port explains it as
// a file in the way inside a grant. The port decides; the tools only relay it.

import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { nextStepForToolFailure } from '../../../turn-loop/tool-failure-next-steps.js';
import type { FileWorkspacePort, InGrantRefusal } from '../file-workspace-port.js';
import { buildFsTools } from '../fs-tools.js';

type Executable = { readonly execute: (input: unknown, options?: unknown) => Promise<unknown> };

const grant: FolderGrant = {
  id: 'grant-cafe',
  agentId: 'assistant',
  path: '/Users/casey/Cafe',
  read: true,
  write: true,
  grantedAt: '2026-10-01T00:00:00.000Z',
};

const unused = (): never => {
  throw new Error('a refused path must not reach the filesystem');
};

/** A port that refuses every path, optionally with an in-grant reason. */
function refusingPort(
  explain?: (path: string, grants: readonly FolderGrant[]) => InGrantRefusal | null
) {
  const port: FileWorkspacePort = {
    resolveWithinGrant: async () => null,
    ...(explain ? { explainRefusal: async (path, grants) => explain(path, grants) } : {}),
    readFile: unused,
    readSnapshot: unused,
    writeFile: unused,
    statFile: unused,
    listDirectory: unused,
    walkFiles: unused,
  };
  return port;
}

const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['fs.read', { path: '/Users/casey/Cafe/site/index.html' }],
  ['fs.write', { path: '/Users/casey/Cafe/site/index.html', contents: '<h1>Menu</h1>' }],
  ['fs.edit', { path: '/Users/casey/Cafe/site/index.html', contents: '<h1>Menu</h1>' }],
  ['fs.list', { path: '/Users/casey/Cafe/site/index.html' }],
  ['fs.search', { path: '/Users/casey/Cafe/site/index.html', containsText: 'soup' }],
];

describe('fs tools relay why a path was refused', () => {
  it.each(CALLS)('%s names a file in the way inside the grant', async (name, input) => {
    const asked: unknown[] = [];
    const port = refusingPort((path, grants) => {
      asked.push([path, grants]);
      return { reason: 'not_a_folder', fileInTheWay: 'site' };
    });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;
    const result = await tools[name]?.execute(input, { abortSignal: undefined });
    expect(result).toEqual({
      ok: false,
      error: createSafeToolError('not_a_folder'),
      fileInTheWay: 'site',
    });
    // Explained against the path and grants that refused it.
    expect(asked).toEqual([[input.path, [grant]]]);
    expect(nextStepForToolFailure(result)).toMatch(/file, not a folder/);
  });

  it.each(
    CALLS
  )('%s stays out_of_grant when the port gives no in-grant reason', async (name, input) => {
    for (const port of [refusingPort(), refusingPort(() => null)]) {
      const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<
        string,
        Executable
      >;
      await expect(tools[name]?.execute(input, { abortSignal: undefined })).resolves.toEqual({
        ok: false,
        error: createSafeToolError('out_of_grant'),
      });
    }
  });
});
