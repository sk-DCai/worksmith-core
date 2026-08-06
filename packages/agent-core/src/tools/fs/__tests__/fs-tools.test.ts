import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { err, ok, type Result } from '../../../shared/result.js';
import type {
  FileStat,
  FileWorkspaceError,
  FileWorkspacePort,
  WriteFileOutcome,
} from '../file-workspace-port.js';
import { buildFsTools, getFsToolMetadata } from '../fs-tools.js';

const HOME = '/Users/casey';

const grant: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Design',
  read: true,
  write: true,
  grantedAt: '2026-07-21T00:00:00.000Z',
};

interface FakeFile {
  contents: string;
}

const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

/**
 * In-memory fake port. `resolveWithinGrant` returns the path unchanged when it
 * is a descendant of a granted folder and contains no `..` segment; otherwise
 * null. This mirrors the production contract closely enough for tool-contract
 * tests without touching disk.
 */
function makeFakePort(seed: Record<string, string> = {}): FileWorkspacePort {
  const files = new Map<string, FakeFile>(
    Object.entries(seed).map(([path, contents]) => [path, { contents }])
  );
  const withinGrant = (path: string, grants: readonly FolderGrant[]): boolean => {
    if (path.split('/').includes('..')) return false;
    return grants.some((g) => g.path === path || path.startsWith(`${g.path}/`));
  };
  return {
    async resolveWithinGrant(path, grants) {
      return withinGrant(path, grants) ? path : null;
    },
    async readFile(path): Promise<Result<string, FileWorkspaceError>> {
      const file = files.get(path);
      return file ? ok(file.contents) : err(createSafeToolError('not_found'));
    },
    async writeFile(path, contents): Promise<Result<WriteFileOutcome, FileWorkspaceError>> {
      const created = !files.has(path);
      files.set(path, { contents });
      return ok({ created, bytesWritten: byteLength(contents) });
    },
    async statFile(path): Promise<Result<FileStat, FileWorkspaceError>> {
      const file = files.get(path);
      return ok({
        exists: file !== undefined,
        isFile: file !== undefined,
        sizeBytes: file ? byteLength(file.contents) : 0,
      });
    },
  };
}

type Executable = {
  readonly execute: (input: unknown) => Promise<unknown>;
};

function toolOf(name: string, ctx: Parameters<typeof buildFsTools>[0]): Executable {
  const tools = buildFsTools(ctx);
  return tools[name] as unknown as Executable;
}

describe('fs tool metadata', () => {
  it('declares permission keys and risk profiles', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const tools = buildFsTools(ctx);
    expect(Object.keys(tools).sort()).toEqual(['fs.edit', 'fs.read', 'fs.write']);
    expect(getFsToolMetadata(tools['fs.read'])).toMatchObject({ permissionKey: 'fs.read' });
    expect(getFsToolMetadata(tools['fs.write'])).toMatchObject({ permissionKey: 'fs.write' });
    expect(getFsToolMetadata(tools['fs.edit'])).toMatchObject({ permissionKey: 'fs.edit' });
  });

  it('summarize produces a plain-language question and risk profile', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getFsToolMetadata(buildFsTools(ctx)['fs.write']);
    const summary = meta?.summarize({ path: '/Users/casey/Design/hero.md', contents: 'hi' });
    expect(summary?.question).toBe('Save a new file hero.md in ~/Design/?');
    expect(summary?.riskProfile).toBe('medium');
  });
});

describe('fs.write', () => {
  it('writes a file within a grant and reports created', async () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.write', ctx).execute({
      path: '/Users/casey/Design/hero.md',
      contents: 'hello',
    })) as { ok: boolean; created?: boolean };
    expect(result.ok).toBe(true);
    expect(result.created).toBe(true);
  });

  it('rejects a write outside every grant (write_rejects_outside_grant)', async () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.write', ctx).execute({
      path: '/Users/casey/Secrets/leak.md',
      contents: 'nope',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });

  it('rejects a traversal path (traversal_rejected)', async () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.write', ctx).execute({
      path: '/Users/casey/Design/../Secrets/leak.md',
      contents: 'nope',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });
});

describe('fs.read', () => {
  it('reads a file within a grant', async () => {
    const ctx = {
      port: makeFakePort({ '/Users/casey/Design/hero.md': 'the copy' }),
      grants: [grant],
      homeDir: HOME,
    };
    const result = (await toolOf('fs.read', ctx).execute({
      path: '/Users/casey/Design/hero.md',
    })) as { ok: boolean; contents?: string };
    expect(result.ok).toBe(true);
    expect(result.contents).toBe('the copy');
  });

  it('rejects a read outside grant', async () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.read', ctx).execute({
      path: '/etc/passwd',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });
});

describe('fs.edit', () => {
  it('produces a diffstat of added and removed lines (edit_produces_diffstat)', async () => {
    const ctx = {
      port: makeFakePort({ '/Users/casey/Design/hero.md': 'a\nb\nc\n' }),
      grants: [grant],
      homeDir: HOME,
    };
    const result = (await toolOf('fs.edit', ctx).execute({
      path: '/Users/casey/Design/hero.md',
      contents: 'a\nB\nc\nd\n',
    })) as { ok: boolean; diffstat?: { added: number; removed: number } };
    expect(result.ok).toBe(true);
    // old: a,b,c (3 lines) -> new: a,B,c,d (4 lines). b removed, B and d added.
    expect(result.diffstat).toEqual({ added: 2, removed: 1 });
  });

  it('reports zero diffstat when contents are unchanged', async () => {
    const ctx = {
      port: makeFakePort({ '/Users/casey/Design/hero.md': 'x\ny\n' }),
      grants: [grant],
      homeDir: HOME,
    };
    const result = (await toolOf('fs.edit', ctx).execute({
      path: '/Users/casey/Design/hero.md',
      contents: 'x\ny\n',
    })) as { ok: boolean; diffstat?: { added: number; removed: number } };
    expect(result.diffstat).toEqual({ added: 0, removed: 0 });
  });

  it('rejects editing a file outside grant', async () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.edit', ctx).execute({
      path: '/tmp/evil.md',
      contents: 'x',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });
});
