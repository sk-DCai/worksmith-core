/**
 * Local filesystem spill store — the storage half of the spill policy
 * (plan §3.2-8, §7 W0b).
 *
 * Ported from deepseek-harness@47f9438 `packages/spill/spill-local/src/store.ts`:
 * the private 0700 `mkdtemp` root at :27-30, `encodeSegment` at :48-63, the
 * scoped directory at :73-76, and the exclusive owner-only write at :107-120.
 *
 * Three properties are the whole point and none of them is optional:
 *
 * - The root is an UNPREDICTABLE 0700 `mkdtemp` directory. A predictable,
 *   world-readable path would let any other local account read spilled tool
 *   output — which is whatever the agent just read or fetched — or pre-create a
 *   symlink at the path we are about to write.
 * - The filename is derived through an INJECTIVE segment encoding, so an
 *   attacker-influenced tool name can neither traverse (`../`), nor collide with
 *   another tool's spill, nor produce an empty segment.
 * - The write is `open(path, 'wx', 0o600)` followed by an explicit `fchmod`:
 *   exclusive, so it fails on ANY existing path (symlink included) rather than
 *   following a planted target, and owner-only, so the file is no more readable
 *   than the directory holding it. The mode passed to `open` is a REQUEST the
 *   host's umask is subtracted from, so what lands on disk is `0o600 & ~umask` —
 *   the mode this module claims to set only under the umask the developer
 *   happened to be running. `fchmod` states it outright, on the descriptor we
 *   already hold (never on a path something could swap underneath us) and before
 *   a byte of content exists.
 *
 * This is the only module in agent-core that touches the filesystem; the policy
 * that decides WHEN to spill is `spill/policy.ts` and stays pure.
 */

import { mkdtempSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A written spill file, as the model-facing notice will name it. */
export interface SpillRef {
  /** Absolute path of the written file. */
  readonly locator: string;
  /** UTF-8 byte length of the stored text. */
  readonly bytes: number;
}

export interface SaveTextSpillInput {
  /** Scopes the directory — the run id, so one run's spills sit together. */
  readonly scopeId: string;
  /** Caller-suggested base name; sanitized to one safe segment before use. */
  readonly suggestedName: string;
  /** The full text to persist. */
  readonly text: string;
}

export interface SpillStore {
  saveText(input: SaveTextSpillInput): Promise<SpillRef>;
}

let defaultRoot: string | undefined;

/**
 * The default spill root: a private (0700) per-process directory under the OS
 * temp dir, created lazily on the first oversized result so a process that never
 * spills never touches the disk.
 */
export function spillRootDir(): string {
  defaultRoot ??= mkdtempSync(join(tmpdir(), 'worksmith-spill-'));
  return defaultRoot;
}

/**
 * Encode an arbitrary string as ONE safe path segment, injectively over all JS
 * (UTF-16) strings. Every code unit is either kept literally (`[A-Za-z0-9._-]`,
 * minus `~`) or escaped as `~XXXX`; `~` escapes itself, so the mapping is
 * reversible and distinct inputs never collide. `.` and `..` are escaped whole
 * so a segment can never traverse, and the empty string encodes to `~` rather
 * than to an empty segment. (Donor `store.ts:48-63`.)
 */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) return '~';
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const char = raw[index] as string;
    out +=
      char !== '~' && /^[A-Za-z0-9._-]$/u.test(char)
        ? char
        : `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/** The scope-scoped directory: `<root>/scope-<encoded scope id>`. */
export function spillScopeDir(root: string, scopeId: string): string {
  return join(root, `scope-${encodeSegment(scopeId)}`);
}

/** Twelve hex characters of unpredictability in front of the readable name. */
function randomPrefix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface CreateLocalSpillStoreOptions {
  /** Override the lazily created private root (tests, or a host-chosen location). */
  readonly root?: string;
}

/**
 * A store that writes each spill to a fresh file under a scope directory.
 *
 * The filename is a random hex prefix plus the encoded suggested name: the
 * prefix defeats symlink planting even inside a shared root, and the readable
 * suffix keeps the file identifiable to a human who opens the directory.
 */
export function createLocalSpillStore(options: CreateLocalSpillStoreOptions = {}): SpillStore {
  return {
    async saveText(input: SaveTextSpillInput): Promise<SpillRef> {
      const root = options.root ?? spillRootDir();
      const dir = spillScopeDir(root, input.scopeId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${randomPrefix()}-${encodeSegment(input.suggestedName)}`);
      const handle = await open(path, 'wx', 0o600);
      try {
        // The umask does not get a vote on THIS. `open`'s mode is masked by the
        // process umask, so the file this module documents as `0o600` is really
        // `0o600 & ~umask` — a mode set by the host rather than by us, and one
        // no caller can rely on. A spill is whatever the agent just read or
        // fetched, so its mode is worth stating rather than requesting.
        // `fchmod` sets the bits on the descriptor we already hold, before a
        // byte of content is written to it.
        await handle.chmod(0o600);
        await handle.writeFile(input.text, 'utf8');
      } finally {
        await handle.close();
      }
      return { locator: path, bytes: new TextEncoder().encode(input.text).byteLength };
    },
  };
}
