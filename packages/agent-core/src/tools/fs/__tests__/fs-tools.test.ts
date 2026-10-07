import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { compareCostAsync } from '../../../memory/__tests__/cost-ratio.js';
import { err, ok, type Result } from '../../../shared/result.js';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import type {
  DirectoryEntry,
  DirectoryListing,
  FileSnapshot,
  FileStat,
  FileWalk,
  FileWorkspaceError,
  FileWorkspacePort,
  WalkedFile,
  WriteFileOutcome,
} from '../file-workspace-port.js';
import {
  buildFsTools,
  MAX_LIST_ENTRIES,
  MAX_MATCHES_PER_FILE,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_RESULT_FILES,
} from '../fs-tools.js';
import { FS_GRANT_GATED_PERMISSION_KEYS, FS_OVERWRITE_PERMISSION_KEY } from '../permission-keys.js';
import { READ_LIMIT_BYTES } from '../read-range.js';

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

/** Stand-in for the port's real digest: the tool layer treats it as opaque. */
const fakeHash = (contents: string): string => `fake:${byteLength(contents)}:${contents}`;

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
    async walkFiles(path, options): Promise<Result<FileWalk, FileWorkspaceError>> {
      if (files.has(path)) return err(createSafeToolError('not_a_directory'));
      if (!directories.has(path)) return err(createSafeToolError('directory_not_found'));
      const prefix = `${path}/`;
      const walked: WalkedFile[] = [];
      let entriesScanned = 0;
      let truncated = false;
      for (const filePath of [...files.keys()].filter((p) => p.startsWith(prefix)).sort()) {
        if (filePath.slice(prefix.length).split('/').length - 1 > options.maxDepth) {
          truncated = true;
          continue;
        }
        if (entriesScanned >= options.maxEntries) {
          truncated = true;
          break;
        }
        entriesScanned += 1;
        walked.push({
          path: filePath,
          sizeBytes: byteLength(files.get(filePath)?.contents ?? ''),
        });
      }
      return ok({ files: walked, entriesScanned, truncated });
    },
    async readFile(path): Promise<Result<string, FileWorkspaceError>> {
      const file = files.get(path);
      return file ? ok(file.contents) : err(createSafeToolError('not_found'));
    },
    async readSnapshot(path): Promise<Result<FileSnapshot, FileWorkspaceError>> {
      const file = files.get(path);
      return file
        ? ok({ contents: file.contents, contentHash: fakeHash(file.contents) })
        : err(createSafeToolError('not_found'));
    },
    async writeFile(
      path,
      contents,
      options
    ): Promise<Result<WriteFileOutcome, FileWorkspaceError>> {
      const previous = files.get(path);
      if (options?.precondition !== undefined) {
        const actual = previous === undefined ? null : fakeHash(previous.contents);
        if (actual !== options.precondition.expectedContentHash) {
          return err(createSafeToolError('file_changed_since_read'));
        }
      }
      files.set(path, { contents });
      return ok({
        created: previous === undefined,
        bytesWritten: byteLength(contents),
        contentHash: fakeHash(contents),
        previousContents: previous?.contents ?? null,
      });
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
    expect(Object.keys(tools).sort()).toEqual([
      'fs.edit',
      'fs.list',
      'fs.read',
      'fs.search',
      'fs.write',
    ]);
    expect(getGatedToolMetadata(tools['fs.read'])).toMatchObject({ permissionKey: 'fs.read' });
    expect(getGatedToolMetadata(tools['fs.write'])).toMatchObject({ permissionKey: 'fs.write' });
    expect(getGatedToolMetadata(tools['fs.edit'])).toMatchObject({ permissionKey: 'fs.edit' });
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
    expect(getGatedToolMetadata(buildFsTools(ctx)['fs.list'])).toMatchObject({
      permissionKey: 'fs.read',
      riskProfile: 'low',
    });
  });

  /**
   * The pinning test for {@link FS_GRANT_GATED_PERMISSION_KEYS}.
   *
   * That constant is a CLAIM about these tools, made for a reader that must not
   * re-derive the preflight: the effective-access read model, whose unscoped
   * "Anywhere else" row reports `deny` for these families because no fs call can
   * land outside a grant, whatever the compiled ruleset says. If a tool ever
   * stopped preflighting, the constant would go on promising a refusal the tools
   * no longer make — so the claim is checked against the tools, here, rather
   * than trusted.
   *
   * Every built tool is driven at a path outside every grant, and every one of
   * them must answer `out_of_grant`. `fs.overwrite` has no tool of its own: it
   * is the key `fs.write`/`fs.edit` carry over an existing file, so it is
   * covered by theirs and asserted to be exactly that.
   */
  it('refuses every fs tool outside a grant, which is what the gated-key list claims', async () => {
    const ctx = {
      port: makeFakePort({ '/Users/casey/Secrets/private.md': 'passphrase' }),
      grants: [grant],
      homeDir: HOME,
    };
    const tools = buildFsTools(ctx);
    const outside = '/Users/casey/Secrets/private.md';

    for (const [name, input] of [
      ['fs.read', { path: outside }],
      ['fs.list', { path: '/Users/casey/Secrets' }],
      ['fs.write', { path: outside, contents: 'x' }],
      ['fs.edit', { path: outside, contents: 'x' }],
      ['fs.search', { path: '/Users/casey/Secrets', containsText: 'x' }],
    ] as const) {
      expect(await toolOf(name, ctx).execute(input)).toEqual({
        ok: false,
        error: createSafeToolError('out_of_grant'),
      });
    }

    // …and the list names exactly the keys those tools are judged under.
    const declared = new Set(
      Object.values(tools).map((tool) => getGatedToolMetadata(tool)?.permissionKey)
    );
    for (const key of FS_GRANT_GATED_PERMISSION_KEYS) {
      expect(key === 'fs.overwrite' || declared.has(key)).toBe(true);
    }
    expect([...FS_GRANT_GATED_PERMISSION_KEYS]).toContain(FS_OVERWRITE_PERMISSION_KEY);
  });

  // C-29: the question names the file and the GRANTED FOLDER by its own name —
  // the folder the user chose, and the name they know it by. The path itself is
  // said exactly once per card, on the detail row `redactedArgs` feeds.
  it('summarize produces a plain-language question and risk profile', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getGatedToolMetadata(buildFsTools(ctx)['fs.write']);
    const summary = meta?.summarize({ path: '/Users/casey/Design/hero.md', contents: 'hi' });
    expect(summary?.question).toBe('Save a new file hero.md in Design?');
    expect(summary?.redactedArgs).toEqual({ path: '~/Design/hero.md' });
    expect(summary?.riskProfile).toBe('medium');
  });

  it('summarizes a listing as a folder question', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getGatedToolMetadata(buildFsTools(ctx)['fs.list']);
    const summary = meta?.summarize({ path: '/Users/casey/Design' });
    expect(summary?.question).toBe('List the files and folders in Design?');
    expect(summary?.riskProfile).toBe('low');
  });

  /**
   * Same reasoning as the listing, and it survives the "but a search is bulk"
   * objection: a search reaches no path `fs.read` cannot already open, through
   * the identical grant boundary and the identical read port, and its bounded
   * result discloses FEWER bytes than one `fs.read` of a large file. A private
   * key would match nothing in the compiled defaults, fall through to the
   * evaluator's `ask`, and put a card in front of every search — with no
   * category, column or surface from which to grant it.
   */
  it('judges a search under the read key at low risk', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    expect(getGatedToolMetadata(buildFsTools(ctx)['fs.search'])).toMatchObject({
      permissionKey: 'fs.read',
      riskProfile: 'low',
    });
  });

  it('summarizes a search by naming what is searched for and where', () => {
    const ctx = { port: makeFakePort(), grants: [grant], homeDir: HOME };
    const meta = getGatedToolMetadata(buildFsTools(ctx)['fs.search']);
    const summary = meta?.summarize({
      path: '/Users/casey/Design',
      containsText: 'launch date',
    });
    expect(summary?.question).toBe('Search the files in Design for “launch date”?');
    expect(summary?.riskProfile).toBe('low');
  });

  // OUTPUTS-GRANT-1 v1.1 (CL-989 F2): the resolver accepts any path under a
  // grant, made or not, so a workspace root grant alone would let the run's
  // not-yet-made outputs folder be named. Offered means `fs.list` would open it.
  it('names a granted folder only once it exists as a folder', async () => {
    const root: FolderGrant = { ...grant, id: 'workspace', path: '/Users/casey/Wren' };
    const outputs: FolderGrant = {
      ...grant,
      id: 'outputs',
      path: '/Users/casey/Wren/work/.worksmith/outputs/task-1',
      write: false,
    };
    const note = (port: FileWorkspacePort) =>
      getGatedToolMetadata(
        buildFsTools({ port, grants: [root, outputs], homeDir: HOME })['fs.write']
      )?.turnContext?.();
    const named = '~/Wren/work/.worksmith/outputs/task-1 (read only)';

    const absent = await note(makeFakePort({}, [root.path]));
    expect(absent).toContain('~/Wren (read and write)');
    expect(absent).not.toContain(named);
    expect(await note(makeFakePort({ [outputs.path]: 'price list' }, [root.path]))).not.toContain(
      named
    );
    expect(await note(makeFakePort({}, [root.path, outputs.path]))).toContain(named);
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

describe('fs.search', () => {
  const seeded = {
    '/Users/casey/Design/hero.md': 'the copy\nships on Friday\n',
    '/Users/casey/Design/notes.txt': 'nothing here\n',
    '/Users/casey/Design/spring/brief.md': 'intro\nships on Friday too\nend\n',
  };
  const ctxWith = (files: Record<string, string> = seeded) => ({
    port: makeFakePort(files),
    grants: [grant],
    homeDir: HOME,
  });

  type SearchFile = {
    readonly path: string;
    readonly sizeBytes: number;
    readonly matches: readonly { readonly line: number; readonly text: string }[];
    readonly totalMatches: number;
    readonly truncated: boolean;
  };
  type SearchResult = {
    readonly ok: boolean;
    readonly path?: string;
    readonly files?: readonly SearchFile[];
    readonly totalFiles?: number;
    readonly truncated?: boolean;
    readonly skippedBinaryFiles?: number;
    readonly skippedLargeFiles?: number;
    readonly notice?: string;
    readonly error?: { readonly code: string; readonly message: string };
  };

  const search = (input: unknown, files?: Record<string, string>): Promise<SearchResult> =>
    toolOf('fs.search', ctxWith(files)).execute(input) as Promise<SearchResult>;

  it('finds text across the subtree and reports the line it is on', async () => {
    const result = await search({
      path: '/Users/casey/Design',
      containsText: 'ships on Friday',
    });

    expect(result.ok).toBe(true);
    expect(result.files?.map((file) => file.path)).toEqual([
      '/Users/casey/Design/hero.md',
      '/Users/casey/Design/spring/brief.md',
    ]);
    expect(result.files?.[0]?.matches).toEqual([{ line: 2, text: 'ships on Friday' }]);
    expect(result.files?.[1]?.matches).toEqual([{ line: 2, text: 'ships on Friday too' }]);
    expect(result.totalFiles).toBe(2);
    expect(result.truncated).toBe(false);
  });

  // Unlike fs.list, search is recursive by contract — `spring/brief.md` is the
  // whole point. The listing tool is the one that promises a single level.
  it('descends into subfolders', async () => {
    const result = await search({ path: '/Users/casey/Design', namePattern: '*.md' });
    expect(result.files?.map((file) => file.path)).toContain('/Users/casey/Design/spring/brief.md');
    expect(result.files?.map((file) => file.path)).not.toContain('/Users/casey/Design/notes.txt');
  });

  it('reports sizes and no matches for a name-only search', async () => {
    const result = await search({ path: '/Users/casey/Design', namePattern: 'notes.txt' });
    expect(result.files).toEqual([
      {
        path: '/Users/casey/Design/notes.txt',
        sizeBytes: 13,
        matches: [],
        totalMatches: 0,
        truncated: false,
      },
    ]);
  });

  /**
   * The combination is why this is ONE tool and not two. "Where is the launch
   * date in the markdown" is a single question; with a separate glob tool and a
   * separate grep tool the model has to glob, then read every hit, spending a
   * turn and a context window on what is one call here.
   */
  it('narrows a content search by name pattern in the same call', async () => {
    const result = await search({
      path: '/Users/casey/Design',
      namePattern: 'spring/*.md',
      containsText: 'ships on Friday',
    });
    expect(result.files?.map((file) => file.path)).toEqual(['/Users/casey/Design/spring/brief.md']);
  });

  it('refuses a search that says neither what to find nor what to match', async () => {
    const result = await search({ path: '/Users/casey/Design' });
    expect(result.ok).toBe(false);
    expect(result.error).toEqual(createSafeToolError('search_needs_a_pattern'));
  });

  it('rejects a search rooted outside every grant', async () => {
    const result = await search({ path: '/etc', containsText: 'root' });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });

  it('rejects a traversal path', async () => {
    const result = await search({
      path: '/Users/casey/Design/../Secrets',
      containsText: 'x',
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('out_of_grant');
  });

  // F-13, the shape that matters most for a recursive tool: one search touches
  // an entire subtree, so a revoked folder must stop it at the very next call.
  it('refuses the next search once the grant is revoked', async () => {
    let grants: readonly FolderGrant[] = [grant];
    const tool = toolOf('fs.search', {
      port: makeFakePort(seeded),
      grants: () => grants,
      homeDir: HOME,
    });

    expect(await tool.execute({ path: '/Users/casey/Design', containsText: 'copy' })).toMatchObject(
      { ok: true }
    );
    grants = [];
    expect(await tool.execute({ path: '/Users/casey/Design', containsText: 'copy' })).toEqual({
      ok: false,
      error: createSafeToolError('out_of_grant'),
    });
  });

  /**
   * The walk is careful, but "careful" is not a security boundary — the tool
   * must not TRUST it. Every path a match is reported from goes back through
   * `resolveWithinGrant` against the live grants before it is read, so a walk
   * that strayed (a bug, a race, a link realized between the readdir and here)
   * can leak a name but never a byte.
   */
  it('drops a walked path that is no longer inside the grant', async () => {
    const port = makeFakePort(seeded);
    const leaky: FileWorkspacePort = {
      ...port,
      async walkFiles() {
        return ok({
          files: [
            { path: '/Users/casey/Design/hero.md', sizeBytes: 24 },
            { path: '/Users/casey/Secrets/keys.md', sizeBytes: 10 },
          ],
          entriesScanned: 2,
          truncated: false,
        });
      },
      async readFile(path) {
        if (path === '/Users/casey/Secrets/keys.md') return ok('ships on Friday');
        return await port.readFile(path);
      },
    };
    const result = (await toolOf('fs.search', {
      port: leaky,
      grants: [grant],
      homeDir: HOME,
    }).execute({
      path: '/Users/casey/Design',
      containsText: 'ships on Friday',
    })) as SearchResult;

    expect(result.files?.map((file) => file.path)).toEqual(['/Users/casey/Design/hero.md']);
  });

  // F-44: a PNG rendered as a grid of `\x89PNG`/`IHDR`. A binary hit is never
  // useful to the model, and the skip is DISCLOSED so an absent result is not
  // read as proof the text is not there.
  it('skips binary files and says how many it skipped', async () => {
    const result = await search(
      { path: '/Users/casey/Design', containsText: 'IHDR' },
      {
        '/Users/casey/Design/logo.png': 'PNG\r\n\n\rIHDR\u0000\u0000 IHDR',
        '/Users/casey/Design/hero.md': 'IHDR is a PNG chunk\n',
      }
    );

    expect(result.files?.map((file) => file.path)).toEqual(['/Users/casey/Design/hero.md']);
    expect(result.skippedBinaryFiles).toBe(1);
    expect(result.notice).toMatch(/binar/iu);
  });

  // A 100 MB file was refused elsewhere in 858 ms from an fstat before any read.
  // The walk already carries the size, so the skip costs nothing at all here.
  it('skips a file past the size cap without reading it and says so', async () => {
    const huge = 'x'.repeat(MAX_SEARCH_FILE_BYTES + 1);
    const result = await search(
      { path: '/Users/casey/Design', containsText: 'needle' },
      {
        '/Users/casey/Design/dump.log': `${huge}needle`,
        '/Users/casey/Design/hero.md': 'needle\n',
      }
    );

    expect(result.files?.map((file) => file.path)).toEqual(['/Users/casey/Design/hero.md']);
    expect(result.skippedLargeFiles).toBe(1);
    expect(result.notice).toMatch(/too large|size/iu);
  });

  it('discloses the per-file match cap alongside the true count', async () => {
    const lines = Array.from({ length: MAX_MATCHES_PER_FILE + 7 }, () => 'needle').join('\n');
    const result = await search(
      { path: '/Users/casey/Design', containsText: 'needle' },
      { '/Users/casey/Design/many.md': `${lines}\n` }
    );

    const file = result.files?.[0];
    expect(file?.matches).toHaveLength(MAX_MATCHES_PER_FILE);
    expect(file?.totalMatches).toBe(MAX_MATCHES_PER_FILE + 7);
    expect(file?.truncated).toBe(true);
    expect(result.notice).toContain(String(MAX_MATCHES_PER_FILE + 7));
  });

  it('discloses the files cap alongside the true total, deterministically', async () => {
    const many: Record<string, string> = {};
    for (let index = 0; index < MAX_SEARCH_RESULT_FILES + 12; index += 1) {
      many[`/Users/casey/Design/${String(index).padStart(4, '0')}.md`] = 'needle\n';
    }
    const result = await search({ path: '/Users/casey/Design', containsText: 'needle' }, many);

    expect(result.files).toHaveLength(MAX_SEARCH_RESULT_FILES);
    expect(result.totalFiles).toBe(MAX_SEARCH_RESULT_FILES + 12);
    expect(result.truncated).toBe(true);
    expect(result.notice).toContain(String(MAX_SEARCH_RESULT_FILES + 12));
    // Path-sorted, so the cap cuts the same place on every host and every run.
    expect(result.files?.[0]?.path).toBe('/Users/casey/Design/0000.md');
  });

  it('carries no notice and no skip counts when nothing was cut', async () => {
    const result = await search({ path: '/Users/casey/Design', containsText: 'the copy' });
    expect(result.truncated).toBe(false);
    expect(result.notice).toBeUndefined();
    expect(result.skippedBinaryFiles).toBeUndefined();
    expect(result.skippedLargeFiles).toBeUndefined();
  });

  /**
   * A literal-only search has exactly one way to mislead: the model sends a
   * regex, gets nothing, and concludes the text is absent. Saying so on an
   * empty result turns a silently wrong answer into a self-correcting one.
   */
  it('tells the model the text is matched literally when a regex found nothing', async () => {
    const result = await search({ path: '/Users/casey/Design', containsText: '.*Friday' });
    expect(result.ok).toBe(true);
    expect(result.files).toEqual([]);
    expect(result.notice).toMatch(/literal/iu);
  });

  it('adds no such hint when a plain literal simply is not there', async () => {
    const result = await search({ path: '/Users/casey/Design', containsText: 'Wednesday' });
    expect(result.files).toEqual([]);
    expect(result.notice).toBeUndefined();
  });

  it('answers a backtracking-bait name pattern promptly', async () => {
    const bySearch = (namePattern: string) => () =>
      search({ path: '/Users/casey/Design', namePattern });
    const result = await bySearch(`${'a*'.repeat(40)}b`)();
    expect(result.ok).toBe(true);
    expect(result.files).toEqual([]);
    // Promptly means about what a plain name search over the same folder costs,
    // judged by cost rather than by a wall clock a busy gate can blow
    // (cost-ratio.ts).
    const cost = await compareCostAsync(bySearch(`${'a*'.repeat(40)}b`), bySearch('brief.md'), {
      ratio: 4,
    });
    expect(cost.subjectMs).toBeLessThan(cost.limitMs);
  });

  it('tells a missing folder apart from a file standing where one was expected', async () => {
    const missing = await search({ path: '/Users/casey/Design/nowhere', containsText: 'x' });
    const notADirectory = await search({ path: '/Users/casey/Design/hero.md', containsText: 'x' });
    expect(missing.error).toEqual(createSafeToolError('directory_not_found'));
    expect(notADirectory.error).toEqual(createSafeToolError('not_a_directory'));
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

  // L2-4: a read is re-sent on every later step, so it is bounded like a spill.
  const PATH = '/Users/casey/Design/big.log';
  const BIG = Array.from(
    { length: 6_000 },
    (_v, index) => `row ${index + 1} ${'x'.repeat(20)}`
  ).join('\n');
  const bigCtx = () => ({ port: makeFakePort({ [PATH]: BIG }), grants: [grant], homeDir: HOME });
  type ReadResult = {
    ok: boolean;
    contents: string;
    totalLines?: number;
    startLine?: number;
    endLine?: number;
    notice?: string;
  };

  it('returns an excerpt of a file over the read limit, naming the lines it left out', async () => {
    const result = (await toolOf('fs.read', bigCtx()).execute({ path: PATH })) as ReadResult;
    expect(result.ok).toBe(true);
    expect(new TextEncoder().encode(result.contents).byteLength).toBeLessThanOrEqual(
      READ_LIMIT_BYTES
    );
    expect(result.contents.startsWith('row 1 ')).toBe(true);
    expect(result.contents.endsWith('row 6000 xxxxxxxxxxxxxxxxxxxx')).toBe(true);
    expect(result.totalLines).toBe(6_000);
    expect(result.notice).toMatch(/about lines \d+–\d+ of 6000/u);
  });

  it('reads a line range, 1-based and inclusive', async () => {
    const result = (await toolOf('fs.read', bigCtx()).execute({
      path: PATH,
      startLine: 3000,
      endLine: 3002,
    })) as ReadResult;
    expect(result.contents).toBe(
      ['row 3000 ', 'row 3001 ', 'row 3002 '].map((row) => `${row}${'x'.repeat(20)}`).join('\n')
    );
    expect(result).toMatchObject({ startLine: 3000, endLine: 3002, totalLines: 6_000 });
  });

  it('stops a range at the read limit and says where to continue', async () => {
    const result = (await toolOf('fs.read', bigCtx()).execute({
      path: PATH,
      startLine: 1,
    })) as ReadResult;
    expect(new TextEncoder().encode(result.contents).byteLength).toBeLessThanOrEqual(
      READ_LIMIT_BYTES
    );
    expect(result.endLine).toBeLessThan(6_000);
    expect(result.notice).toContain(`Continue with startLine ${(result.endLine ?? 0) + 1}.`);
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
