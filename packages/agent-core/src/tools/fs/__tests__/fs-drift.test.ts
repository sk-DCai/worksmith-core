// The drift precondition at the TOOL layer: which calls form a precondition,
// what the agent is told when one fails, and what the tool does with the answer.
//
// The port is what enforces the precondition atomically (see
// apps/desktop/src/agent/fs-atomic-write.test.ts). What is proven here is the
// half above it: that a read leaves a receipt, that a write CARRIES that receipt
// down as a precondition rather than dropping it, and that a refusal comes back
// as a distinguishable, actionable sentence instead of a generic failure.

import { createSafeToolError, type FolderGrant } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';
import { err, ok, type Result } from '../../../shared/result.js';
import type {
  FileSnapshot,
  FileStat,
  FileWorkspaceError,
  FileWorkspacePort,
  WriteFileOptions,
  WriteFileOutcome,
} from '../file-workspace-port.js';
import { buildFsTools } from '../fs-tools.js';
import { createInMemoryFileReadReceipts } from '../read-receipts.js';

const grant: FolderGrant = {
  id: 'grant-1',
  agentId: 'assistant',
  path: '/Users/casey/Design',
  read: true,
  write: true,
  grantedAt: '2026-07-21T00:00:00.000Z',
};

const byteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

/** A stand-in content hash: the tool layer treats it as opaque. */
const hashOf = (contents: string): string => `sha:${contents.length}:${contents}`;

interface FakeDisk {
  readonly files: Map<string, string>;
  /** Every precondition the tools handed down, in order. */
  readonly preconditions: Array<string | null | undefined>;
}

/**
 * A fake port that enforces the precondition the way the real one does, so the
 * tool-layer tests exercise the real refusal path without touching disk.
 */
function makeDrifPort(seed: Record<string, string> = {}): {
  readonly port: FileWorkspacePort;
  readonly disk: FakeDisk;
} {
  const files = new Map<string, string>(Object.entries(seed));
  const preconditions: Array<string | null | undefined> = [];
  const port: FileWorkspacePort = {
    async resolveWithinGrant(path, grants) {
      if (path.split('/').includes('..')) return null;
      return grants.some((g) => g.path === path || path.startsWith(`${g.path}/`)) ? path : null;
    },
    async readFile(path): Promise<Result<string, FileWorkspaceError>> {
      const contents = files.get(path);
      return contents === undefined ? err(createSafeToolError('not_found')) : ok(contents);
    },
    async readSnapshot(path): Promise<Result<FileSnapshot, FileWorkspaceError>> {
      const contents = files.get(path);
      return contents === undefined
        ? err(createSafeToolError('not_found'))
        : ok({ contents, contentHash: hashOf(contents) });
    },
    async writeFile(
      path,
      contents,
      options?: WriteFileOptions
    ): Promise<Result<WriteFileOutcome, FileWorkspaceError>> {
      const expected = options?.precondition?.expectedContentHash;
      preconditions.push(options?.precondition === undefined ? undefined : expected);
      const existing = files.get(path);
      if (options?.precondition !== undefined) {
        const actual = existing === undefined ? null : hashOf(existing);
        if (actual !== expected) return err(createSafeToolError('file_changed_since_read'));
      }
      files.set(path, contents);
      return ok({
        created: existing === undefined,
        bytesWritten: byteLength(contents),
        contentHash: hashOf(contents),
        previousContents: existing ?? null,
      });
    },
    async statFile(path): Promise<Result<FileStat, FileWorkspaceError>> {
      const contents = files.get(path);
      return ok({
        exists: contents !== undefined,
        isFile: contents !== undefined,
        sizeBytes: contents === undefined ? 0 : byteLength(contents),
      });
    },
    async listDirectory() {
      return err(createSafeToolError('directory_not_found'));
    },
    async walkFiles() {
      return err(createSafeToolError('directory_not_found'));
    },
  };
  return { port, disk: { files, preconditions } };
}

type Executable = { readonly execute: (input: unknown) => Promise<unknown> };

const HERO = '/Users/casey/Design/hero.md';

describe('drift preconditions', () => {
  it('sends no precondition when nothing has been read', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    const result = await tools['fs.write']?.execute({ path: HERO, contents: 'v2' });

    expect(result).toMatchObject({ ok: true });
    expect(disk.preconditions).toEqual([undefined]);
  });

  it('carries the hash from a prior read down as the precondition', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    await tools['fs.write']?.execute({ path: HERO, contents: 'v2' });

    expect(disk.preconditions).toEqual([hashOf('v1')]);
  });

  /**
   * The refusal the whole feature exists for. It must be a REFUSAL — the file
   * unchanged — and it must be distinguishable from an I/O failure so the model
   * re-reads rather than reporting a broken disk to the user.
   */
  it('refuses a write over bytes that moved, and says why', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'v1 + somebody else');

    const result = (await tools['fs.write']?.execute({ path: HERO, contents: 'v2' })) as {
      ok: boolean;
      error: { code: string; message: string };
    };

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('conflict');
    expect(result.error.message.toLowerCase()).toContain('read');
    expect(disk.files.get(HERO)).toBe('v1 + somebody else');
  });

  it('refuses a drifted fs.edit the same way', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'moved on');

    expect(await tools['fs.edit']?.execute({ path: HERO, contents: 'v2' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  /**
   * `fs.edit` used to read the file itself, immediately before writing, purely
   * to feed the diffstat. That read cannot serve as the precondition — it would
   * always agree with itself — and it was never synchronized with the write, so
   * the diffstat could describe bytes that were already gone. The port now
   * returns what it actually replaced, so `fs.edit` makes ONE call.
   */
  it('makes a single port call for an edit and diffs what was really replaced', async () => {
    const { port } = makeDrifPort({ [HERO]: 'a\nb\n' });
    let reads = 0;
    const counted: FileWorkspacePort = {
      ...port,
      async readFile(path) {
        reads += 1;
        return await port.readFile(path);
      },
      async readSnapshot(path) {
        reads += 1;
        return await port.readSnapshot(path);
      },
    };
    const tools = buildFsTools({ port: counted, grants: [grant] }) as unknown as Record<
      string,
      Executable
    >;

    const result = await tools['fs.edit']?.execute({ path: HERO, contents: 'a\nb\nc\n' });

    expect(result).toMatchObject({ ok: true, diffstat: { added: 1, removed: 0 } });
    expect(reads).toBe(0);
  });

  it('records a receipt from its own write, so the next write is guarded', async () => {
    const { port, disk } = makeDrifPort();
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.write']?.execute({ path: HERO, contents: 'v1' });
    disk.files.set(HERO, 'v1 + somebody else');

    expect(await tools['fs.write']?.execute({ path: HERO, contents: 'v2' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  /** A read that found nothing is still an observation: it says the file was
   * ABSENT, which is exactly the precondition a create needs. */
  it('turns a failed read into an expect-absent precondition', async () => {
    const { port, disk } = makeDrifPort();
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    await tools['fs.write']?.execute({ path: HERO, contents: 'v1' });

    expect(disk.preconditions).toEqual([null]);
    expect(disk.files.get(HERO)).toBe('v1');
  });

  it('refuses a create whose target appeared after the read', async () => {
    const { port, disk } = makeDrifPort();
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'somebody got here first');

    expect(await tools['fs.write']?.execute({ path: HERO, contents: 'v1' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  /**
   * The tool set is rebuilt every turn, but history is now wired and the model
   * carries content ACROSS turns — so a per-tool-set receipt store would lose
   * exactly the staleness it is there to catch. An injected store is how the
   * composition gives the guard a run-shaped lifetime.
   */
  it('shares receipts across tool sets when a store is injected', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const readReceipts = createInMemoryFileReadReceipts();
    const turnOne = buildFsTools({ port, grants: [grant], readReceipts }) as unknown as Record<
      string,
      Executable
    >;
    const turnTwo = buildFsTools({ port, grants: [grant], readReceipts }) as unknown as Record<
      string,
      Executable
    >;

    await turnOne['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'moved on between turns');

    expect(await turnTwo['fs.write']?.execute({ path: HERO, contents: 'v2' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
  });

  it('does not leak receipts between tool sets that were given none', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const turnOne = buildFsTools({ port, grants: [grant] }) as unknown as Record<
      string,
      Executable
    >;
    const turnTwo = buildFsTools({ port, grants: [grant] }) as unknown as Record<
      string,
      Executable
    >;

    await turnOne['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'moved on');

    expect(await turnTwo['fs.write']?.execute({ path: HERO, contents: 'v2' })).toMatchObject({
      ok: true,
    });
  });

  /** A refused write must not be recorded as an observation — otherwise the
   * retry would be measured against bytes that were never on disk. */
  it('leaves the receipt alone when the write was refused', async () => {
    const { port, disk } = makeDrifPort({ [HERO]: 'v1' });
    const tools = buildFsTools({ port, grants: [grant] }) as unknown as Record<string, Executable>;

    await tools['fs.read']?.execute({ path: HERO });
    disk.files.set(HERO, 'theirs');
    await tools['fs.write']?.execute({ path: HERO, contents: 'v2' });
    disk.preconditions.length = 0;
    await tools['fs.write']?.execute({ path: HERO, contents: 'v3' });

    // Still the ORIGINAL read's hash — not the rejected write's contents.
    expect(disk.preconditions).toEqual([hashOf('v1')]);
  });
});
