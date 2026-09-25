/**
 * The spill file writer — the storage half of the spill policy (plan §3.2-8,
 * §7 W0b; L2-4 moved it into the agent's workspace).
 *
 * Ported from deepseek-harness@47f9438 `packages/spill/spill-local/src/store.ts`:
 * `encodeSegment` at :48-63 and the exclusive owner-only write at :107-120.
 *
 * WHERE. The host names one directory per run — production answers
 * `<agent workspace>/work/.worksmith/outputs/<task id>/`, checked and created by
 * the desktop (`tool-output-directory.ts`) — and each full output lands there as
 * `<call id>.<ext>`. That folder is inside the agent's own granted workspace, so
 * the model can read it back with `fs.read`; the old per-process `mkdtemp` root
 * under the OS temp dir was a path the model was told about and could never
 * open (L2-4 card v1.1).
 *
 * Two properties are the whole point and neither is optional:
 *
 * - The filename is derived through an INJECTIVE segment encoding, so a
 *   provider-supplied call id can neither traverse (`../`), nor collide with
 *   another call's output, nor produce an empty segment.
 * - The write is `open(path, 'wx', 0o600)` followed by an explicit `fchmod`:
 *   exclusive, so it fails on ANY existing path (symlink included) rather than
 *   following a planted target, and owner-only whatever the host umask. A call
 *   id seen twice (a re-executed call after a crash) gets a random suffix
 *   rather than overwriting what the first execution recorded.
 *
 * This is the only module in agent-core that touches the filesystem; the policy
 * that decides WHEN to spill is `spill/policy.ts` and stays pure.
 */

import { open } from 'node:fs/promises';
import { join } from 'node:path';

/** A written spill file, as the model-facing pointer will name it. */
export interface SpillRef {
  /** Absolute path of the written file. */
  readonly locator: string;
  /** UTF-8 byte length of the stored text. */
  readonly bytes: number;
}

export interface SaveTextSpillInput {
  /** The tool call whose output this is; names the file. */
  readonly callId: string;
  /** `txt` for one oversized string, `json` for a whole serialized result. */
  readonly extension: 'txt' | 'json';
  /** The full text to persist. */
  readonly text: string;
}

export interface SpillStore {
  saveText(input: SaveTextSpillInput): Promise<SpillRef>;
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

/** Twelve hex characters, for the rare second file under one call id. */
function randomSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface CreateDirectorySpillStoreOptions {
  /**
   * The run's output directory, already created and checked by the host. Asked
   * on each save (lazily), so a run that never spills never touches the disk.
   */
  readonly directory: () => Promise<string>;
}

/** A store that writes each full output to `<directory>/<call id>.<ext>`. */
export function createDirectorySpillStore(options: CreateDirectorySpillStoreOptions): SpillStore {
  return {
    async saveText(input: SaveTextSpillInput): Promise<SpillRef> {
      const directory = await options.directory();
      const name = encodeSegment(input.callId);
      const first = join(directory, `${name}.${input.extension}`);
      const path = (await writeExclusive(first, input.text))
        ? first
        : join(directory, `${name}-${randomSuffix()}.${input.extension}`);
      if (path !== first && !(await writeExclusive(path, input.text))) {
        throw new Error('spill file already exists');
      }
      return { locator: path, bytes: new TextEncoder().encode(input.text).byteLength };
    },
  };
}

/** Write a NEW owner-only file; `false` when the path already exists. */
async function writeExclusive(path: string, text: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    // `open`'s mode is masked by the process umask; `fchmod` on the descriptor
    // we already hold states it outright, before a byte of content is written.
    await handle.chmod(0o600);
    await handle.writeFile(text, 'utf8');
  } finally {
    await handle.close();
  }
  return true;
}
