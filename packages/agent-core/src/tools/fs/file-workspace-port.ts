// The narrow filesystem boundary the fs tools depend on. agent-core stays
// electron/node:fs-free: this module is TYPES ONLY. The desktop composition
// injects a concrete `FileWorkspacePort` (apps/desktop/src/agent/fs-workspace.ts)
// so the tools never import `node:fs`. See w3-design.md §D1.

import type { FolderGrant, SafeToolError, SafeToolErrorCode } from '@worksmith/protocol';
import type { Result } from '../../shared/result.js';

/** Why a filesystem operation could not be performed. */
export type FileWorkspaceErrorCode = SafeToolErrorCode;

/**
 * A typed, display-safe filesystem failure. Never carries raw host detail.
 * It is the protocol's marked {@link SafeToolError}, so the durable sanitizer
 * keeps the authored message instead of blanking it — build one with
 * `createSafeToolError` rather than by hand.
 */
export type FileWorkspaceError = SafeToolError;

/** Metadata for a resolved file. */
export interface FileStat {
  readonly exists: boolean;
  readonly isFile: boolean;
  readonly sizeBytes: number;
}

/** Result of writing a file. */
export interface WriteFileOutcome {
  /** True when the write created a file that did not previously exist. */
  readonly created: boolean;
  /** Byte length written. */
  readonly bytesWritten: number;
}

/**
 * What a directory entry is, decided WITHOUT following links. A link is named
 * as a link rather than as whatever it points at: the grant boundary already
 * refuses to enumerate through one, and reporting a link to a huge file as a
 * small file would mislead the model about what it costs to read next.
 */
export type DirectoryEntryType = 'file' | 'directory' | 'symlink' | 'other';

/** One entry in a single-level directory listing. */
export interface DirectoryEntry {
  /** Base name only — never a path, so nothing here escapes the listed folder. */
  readonly name: string;
  readonly type: DirectoryEntryType;
  /**
   * Byte size, present only for a regular file whose size could be read. Absent
   * means "not known"; it never means zero.
   */
  readonly sizeBytes?: number;
}

/** A single-level directory listing, capped at the caller's limit. */
export interface DirectoryListing {
  /** At most `limit` entries, sorted by name in codepoint order. */
  readonly entries: readonly DirectoryEntry[];
  /**
   * How many entries the folder actually holds. Greater than `entries.length`
   * exactly when the cap cut the listing short, which is what lets the tool
   * disclose the truncation instead of presenting a partial listing as whole.
   */
  readonly totalEntries: number;
}

/** One regular file found by a recursive walk. */
export interface WalkedFile {
  /** Absolute path. Never a directory, and never a symlink — see {@link FileWorkspacePort.walkFiles}. */
  readonly path: string;
  /**
   * Byte size from the walk's own stat. Present on every entry because it is
   * what lets a caller refuse an oversized file BEFORE opening it.
   */
  readonly sizeBytes: number;
}

/** The regular files under a folder, bounded by the caller's caps. */
export interface FileWalk {
  /** Sorted by path, so a cap always cuts the same place on every host. */
  readonly files: readonly WalkedFile[];
  /** Directory entries visited, files and non-files alike. */
  readonly entriesScanned: number;
  /**
   * True when a cap stopped the walk before the subtree was exhausted. A search
   * that looks complete but is not would have the model conclude a file is
   * absent when the walk merely stopped early, so this is never inferred — the
   * walk says so.
   */
  readonly truncated: boolean;
}

/**
 * The bounds a recursive walk must respect. Both are required: a tree can be
 * pathological in either direction — very wide (a `node_modules`) or very deep
 * — and one cap does not contain the other.
 */
export interface FileWalkOptions {
  readonly maxEntries: number;
  readonly maxDepth: number;
}

/**
 * The narrow filesystem port injected into the fs tools. Every method takes a
 * caller-supplied path that MUST be validated against the run's folder grants
 * via {@link FileWorkspacePort.resolveWithinGrant} before any I/O — the tools
 * never touch the filesystem directly.
 */
export interface FileWorkspacePort {
  /**
   * Canonicalize `path` and confirm it resolves within one of `grants`.
   * Rejects traversal (`..`) and symlink escapes. Returns the canonical
   * absolute path on success, or `null` when the path is out of grant. Pure
   * validation — performs no writes.
   */
  resolveWithinGrant(path: string, grants: readonly FolderGrant[]): Promise<string | null>;
  /** Read a file's UTF-8 contents. */
  readFile(path: string): Promise<Result<string, FileWorkspaceError>>;
  /**
   * Write UTF-8 `contents` to `path`, creating parent directories within the
   * grant as needed.
   */
  writeFile(path: string, contents: string): Promise<Result<WriteFileOutcome, FileWorkspaceError>>;
  /** Stat a file without reading it. */
  statFile(path: string): Promise<Result<FileStat, FileWorkspaceError>>;
  /**
   * Enumerate the entries directly inside `path` — one level, never recursive.
   * Returns at most `limit` entries alongside the folder's true entry count so
   * the caller can say how much it is not showing.
   */
  listDirectory(path: string, limit: number): Promise<Result<DirectoryListing, FileWorkspaceError>>;
  /**
   * Recursively enumerate the regular files under `path`, bounded by `options`.
   *
   * Structural only — it finds files, it does not match them. The caller filters
   * and reads, which keeps every matching decision pure and out of the
   * filesystem layer.
   *
   * Implementations MUST NOT follow symlinks: neither descending into a
   * symlinked directory nor reporting a symlinked file. That is what makes the
   * walk terminate (no link can form a cycle) and what stops one call inside a
   * grant from sweeping a tree outside it. Callers must still re-validate every
   * returned path against the live grants — the walk is careful, not a
   * boundary.
   */
  walkFiles(path: string, options: FileWalkOptions): Promise<Result<FileWalk, FileWorkspaceError>>;
}

/**
 * The run's folder grants. A fixed list snapshots them for the tool set's whole
 * life, which is why a folder revoked mid-run used to keep working (E2E finding
 * F-13); a provider function is re-read on EVERY tool call, so a revocation
 * takes effect at the next one. Production passes the provider form.
 */
export type FolderGrantsSource = readonly FolderGrant[] | (() => readonly FolderGrant[]);

/**
 * Runtime-only context threaded into {@link buildFsTools}. The folder grants are
 * set by trusted admission (model-never-sets); the port is the desktop-injected
 * filesystem boundary. `homeDir` shortens user-friendly paths in summaries.
 */
export interface FsToolContext {
  readonly port: FileWorkspacePort;
  readonly grants: FolderGrantsSource;
  /** Absolute home directory used to shorten paths to `~/…` in summaries. */
  readonly homeDir?: string;
}
