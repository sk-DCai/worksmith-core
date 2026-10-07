// What the agent last observed of a file, so a later write can tell whether the
// bytes moved on underneath it (F-18).
//
// `fs.write`/`fs.edit` carried no mtime, size or hash check, so nothing detected
// that a file changed between the model reading it and the model saving it. The
// register noted that the only structural protection was ACCIDENTAL — the model
// could not hold stale content because it had no history to hold it in. History
// is wired now, so the accident is gone and the model genuinely can carry a
// stale copy across turns. This store is the deliberate replacement.
//
// It holds OPAQUE strings. The hash is computed by the filesystem port, which is
// also the only layer that can compare it atomically with the write it guards;
// agent-core stays free of both `node:fs` and `node:crypto` and never learns
// what the string means.

/** How many paths one store remembers before evicting the coldest. */
export const READ_RECEIPT_CAPACITY = 256;

/**
 * What the agent last saw at a path.
 *
 * The tri-state is load-bearing and is not a nullable string dressed up:
 *
 *   - `undefined` — never observed. No precondition can be formed, so the write
 *     proceeds exactly as it did before this existed. Losing a receipt therefore
 *     costs a guard, never a wrong answer.
 *   - `null` — observed to be ABSENT. A real precondition, and the one that
 *     catches a file appearing underneath a create.
 *   - a string — observed holding bytes with this content hash.
 */
export type ObservedContent = string | null;

export interface FileReadReceipts {
  /** Record what a read (or a completed write) saw at `path`. */
  observed(path: string, contentHash: ObservedContent): void;
  /** What was last seen at `path`, or `undefined` when it was never observed. */
  expected(path: string): ObservedContent | undefined;
  /** Drop the receipt for `path`. */
  forget(path: string): void;
  /** How many paths are currently remembered. */
  size(): number;
}

/**
 * A bounded, least-recently-observed store.
 *
 * The bound matters: a long run touching thousands of files must not accumulate
 * a receipt per file for the life of the process. Eviction is safe in the
 * direction it fails — an evicted receipt means the next write is unguarded, not
 * that it is wrongly refused.
 *
 * `Map` iterates in insertion order, so re-inserting on every observation makes
 * the first key the coldest one.
 */
export function createInMemoryFileReadReceipts(
  capacity: number = READ_RECEIPT_CAPACITY
): FileReadReceipts {
  const entries = new Map<string, ObservedContent>();
  const bound = Math.max(1, capacity);
  return {
    observed(path, contentHash) {
      entries.delete(path);
      entries.set(path, contentHash);
      while (entries.size > bound) {
        const coldest = entries.keys().next();
        if (coldest.done === true) break;
        entries.delete(coldest.value);
      }
    },
    expected(path) {
      return entries.has(path) ? entries.get(path) : undefined;
    },
    forget(path) {
      entries.delete(path);
    },
    size() {
      return entries.size;
    },
  };
}
