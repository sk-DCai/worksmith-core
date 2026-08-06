import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { err, ok, type Result } from '../../../shared/result.js';
import type {
  DirectoryEntry,
  DirectoryListing,
  FileStat,
  FileWorkspaceError,
  FileWorkspacePort,
  WriteFileOutcome,
} from '../file-workspace-port.js';
import { buildFsTools, getFsToolMetadata, MAX_LIST_ENTRIES } from '../fs-tools.js';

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

/** Codepoint order — the deterministic sort the listing contract promises. */
const byName = (a: DirectoryEntry, b: DirectoryEntry): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * In-memory fake port. `resolveWithinGrant` returns the path unchanged when it
 * is a descendant of a granted folder and contains no `..` segment; otherwise
 * null. This mirrors the production contract closely enough for tool-contract
 * tests without touching disk.
 *
 * Directories are inferred from the ancestors of every seeded file, plus
 * `extraDirectories` for folders that exist but hold nothing — an empty folder
 * and a missing one are different answers and the tool must tell them apart.
 */
function makeFakePort(
  seed: Record<string, string> = {},
  extraDirectories: readonly string[] = []
): FileWorkspacePort {
  const files = new Map<string, FakeFile>(
    Object.entries(seed).map(([path, contents]) => [path, { contents }])
  );
  const directories = new Set<string>(extraDirectories);
  for (const path of files.keys()) {
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      directories.add(path.slice(0, cut));
    }
  }
  const withinGrant = (path: string, grants: readonly FolderGrant[]): boolean => {
    if (path.split('/').includes('..')) return false;
    return grants.some((g) => g.path === path || path.startsWith(`${g.path}/`));
  };
  return {
    async resolveWithinGrant(path, grants) {
      return withinGrant(path, grants) ? path : null;
    },
    async listDirectory(path, limit): Promise<Result<DirectoryListing, FileWorkspaceError>> {
      if (files.has(path)) return err(createSafeToolError('not_a_directory'));
      if (!directories.has(path)) return err(createSafeToolError('directory_not_found'));
      const prefix = `${path}/`;
      const children = new Map<string, DirectoryEntry>();
      for (const [filePath, file] of files) {
        if (!filePath.startsWith(prefix)) continue;
        const rest = filePath.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          children.set(name, { name, type: 'directory' });
          continue;
        }
        children.set(rest, { name: rest, type: 'file', sizeBytes: byteLength(file.contents) });
      }
      const sorted = [...children.values()].sort(byName);
      return ok({ entries: sorted.slice(0, limit), totalEntries: sorted.length });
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
    expect(Object.keys(tools).sort()).toEqual(['fs.edit', 'fs.list', 'fs.read', 'fs.write']);
    expect(getFsToolMetadata(tools['fs.read'])).toMatchObject({ permissionKey: 'fs.read' });
    expect(getFsToolMetadata(tools['fs.write'])).toMatchObject({ permissionKey: 'fs.write' });
    expect(getFsToolMetadata(tools['fs.edit'])).toMatchObject({ permissionKey: 'fs.edit' });
  });

  /**
   * A listing is judged under the READ key on purpose. It discloses strictly
   * less than `fs.read` already may — names and sizes rather than bytes — over
   * exactly the same grant boundary, so no path is reachable by a list that a
   * read cannot already open. A private `fs.list` key would match no rule in
   * the compiled defaults or card layers and fall through to the evaluator's
   * `ask`, putting an approval card in front of every directory an agent tries
   * to explore.
   */
  it('judges a listing under the read key at low risk', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    expect(getFsToolMetadata(buildFsTools(ctx)['fs.list'])).toMatchObject({
      permissionKey: 'fs.read',
      riskProfile: 'low',
    });
  });

  it('summarize produces a plain-language question and risk profile', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getFsToolMetadata(buildFsTools(ctx)['fs.write']);
    const summary = meta?.summarize({ path: '/Users/casey/Design/hero.md', contents: 'hi' });
    expect(summary?.question).toBe('Save a new file hero.md in ~/Design/?');
    expect(summary?.riskProfile).toBe('medium');
  });

  it('summarizes a listing as a folder question', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getFsToolMetadata(buildFsTools(ctx)['fs.list']);
    const summary = meta?.summarize({ path: '/Users/casey/Design' });
    expect(summary?.question).toBe('List the files and folders in ~/Design?');
    expect(summary?.riskProfile).toBe('low');
  });
});

describe('fs.list', () => {
  const seeded = {
    '/Users/casey/Design/hero.md': 'the copy',
    '/Users/casey/Design/notes.txt': 'ab',
    '/Users/casey/Design/spring/brief.md': 'nested',
  };

  it('enumerates one level, naming the type of each entry', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design',
    })) as { ok: boolean; entries?: readonly DirectoryEntry[]; truncated?: boolean };

    expect(result.ok).toBe(true);
    expect(result.entries).toEqual([
      { name: 'hero.md', type: 'file', sizeBytes: 8 },
      { name: 'notes.txt', type: 'file', sizeBytes: 2 },
      { name: 'spring', type: 'directory' },
    ]);
    expect(result.truncated).toBe(false);
  });

  // A single-level listing is the whole contract: `spring/brief.md` is reachable
  // only by listing `spring` next. Recursion belongs to a future search tool,
  // and a walk the model did not ask for is an unbounded disclosure.
  it('does not descend into subdirectories', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design',
    })) as { entries?: readonly DirectoryEntry[] };
    expect(result.entries?.map((entry) => entry.name)).not.toContain('brief.md');
  });

  it('reports an empty folder as empty rather than as missing', async () => {
    const ctx = {
      port: makeFakePort(seeded, ['/Users/casey/Design/empty']),
      grants: [grant],
      homeDir: HOME,
    };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design/empty',
    })) as { ok: boolean; entries?: readonly DirectoryEntry[]; totalEntries?: number };
    expect(result.ok).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.totalEntries).toBe(0);
  });

  it('rejects a listing outside every grant', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({ path: '/etc' })) as {
      ok: boolean;
      error?: { code: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });

  it('rejects a traversal path', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design/../Secrets',
    })) as { ok: boolean; error?: { code: string } };
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });

  // F-13: the tool set used to snapshot the grant list at construction, so a
  // folder revoked mid-run kept answering. A listing is the cheapest way to
  // sweep a folder, so it must be the FIRST thing a revocation stops.
  it('refuses the next listing once the grant is revoked', async () => {
    let grants: readonly FolderGrant[] = [grant];
    const list = toolOf('fs.list', {
      port: makeFakePort(seeded),
      grants: () => grants,
      homeDir: HOME,
    });

    expect(await list.execute({ path: '/Users/casey/Design' })).toMatchObject({ ok: true });
    grants = [];
    expect(await list.execute({ path: '/Users/casey/Design' })).toEqual({
      ok: false,
      error: createSafeToolError('out_of_grant'),
    });
  });

  // F-03: four structurally different failures used to arrive as one causeless
  // sentence. "There is no such folder" and "that is a file, not a folder" ask
  // the model for different next moves, so they stay different sentences.
  it('tells a missing folder apart from a file standing where one was expected', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const missing = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design/nowhere',
    })) as { ok: boolean; error?: { code: string; message: string } };
    const notADirectory = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design/hero.md',
    })) as { ok: boolean; error?: { code: string; message: string } };

    expect(missing.error).toEqual(createSafeToolError('directory_not_found'));
    expect(notADirectory.error).toEqual(createSafeToolError('not_a_directory'));
    expect(missing.error?.message).not.toBe(notADirectory.error?.message);
    // A folder that is not there is not the same answer as a file that is not
    // there — reusing `not_found`'s "No such file." would say the wrong thing.
    expect(missing.error?.message).not.toBe(createSafeToolError('not_found').message);
  });

  // F-04: a viewer truncated silently and nothing on screen said so. A capped
  // listing that looks complete is the same defect one layer down — the model
  // would conclude a file is absent when it was only cut off.
  it('discloses truncation, the true total, and stays deterministic at the cap', async () => {
    const many: Record<string, string> = {};
    for (let index = 0; index < MAX_LIST_ENTRIES + 50; index += 1) {
      many[`/Users/casey/Design/${String(index).padStart(4, '0')}.md`] = 'x';
    }
    const ctx = { port: makeFakePort(many), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design',
    })) as {
      ok: boolean;
      entries?: readonly DirectoryEntry[];
      totalEntries?: number;
      truncated?: boolean;
      notice?: string;
    };

    expect(result.ok).toBe(true);
    expect(result.entries).toHaveLength(MAX_LIST_ENTRIES);
    expect(result.totalEntries).toBe(MAX_LIST_ENTRIES + 50);
    expect(result.truncated).toBe(true);
    expect(result.notice).toContain(String(MAX_LIST_ENTRIES));
    expect(result.notice).toContain(String(MAX_LIST_ENTRIES + 50));
    // Name-sorted, so the cap always cuts the same place across runs and hosts.
    expect(result.entries?.[0]?.name).toBe('0000.md');
    expect(result.entries?.at(-1)?.name).toBe(
      `${String(MAX_LIST_ENTRIES - 1).padStart(4, '0')}.md`
    );
  });

  it('carries no truncation notice when nothing was cut', async () => {
    const ctx = { port: makeFakePort(seeded), grants: [grant], homeDir: HOME };
    const result = (await toolOf('fs.list', ctx).execute({
      path: '/Users/casey/Design',
    })) as { truncated?: boolean; notice?: string };
    expect(result.truncated).toBe(false);
    expect(result.notice).toBeUndefined();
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
