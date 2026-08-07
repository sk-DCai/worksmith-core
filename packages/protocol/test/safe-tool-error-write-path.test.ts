// The three ways a guarded write can refuse, and why each one has to be its own
// sentence.
//
// F-03 flattened four distinct fs failures into a single causeless line. The
// locked, atomic write path adds three more ways to fail, and they imply three
// completely different next moves:
//
//   - the file drifted under us  -> read it again and re-apply the change;
//   - another write on this same file is still running -> wait and retry;
//   - the replacement step itself failed -> stop; the original is untouched.
//
// A model told only "The file could not be saved." cannot pick between those,
// and a user reading the transcript cannot tell a recoverable conflict from a
// broken disk. So each one is a catalog entry, and this file is the guard that
// they never collapse back into one another.

import { describe, expect, it } from 'vitest';
import {
  createSafeToolError,
  readSafeToolError,
  SAFE_TOOL_ERROR_DEFINITIONS,
  safeToolErrorCodeSchema,
} from '../src/index.js';

const WRITE_PATH_REASONS = [
  'file_changed_since_read',
  'write_blocked',
  'write_not_replaced',
] as const;

describe('write-path refusals', () => {
  it('gives each write-path failure its own authored sentence', () => {
    const messages = WRITE_PATH_REASONS.map((reason) => createSafeToolError(reason).message);
    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(WRITE_PATH_REASONS.length);
  });

  /**
   * A drift refusal is not an I/O failure and must not wear `io_error`'s code:
   * nothing broke, the file simply moved on. `conflict` is the code the rest of
   * the app already uses for "your copy is stale" (the memory surface), so the
   * renderer's existing conflict handling reads it without a new branch.
   */
  it('classifies a drift refusal as a conflict, not an I/O error', () => {
    expect(createSafeToolError('file_changed_since_read').code).toBe('conflict');
    expect(safeToolErrorCodeSchema.safeParse('conflict').success).toBe(true);
  });

  /**
   * The sentence has to carry the RECOVERY. "This file changed" alone leaves the
   * model to guess; naming the re-read is what turns a refusal into a next step.
   */
  it('tells the reader how to recover from drift', () => {
    const message = createSafeToolError('file_changed_since_read').message.toLowerCase();
    expect(message).toContain('changed');
    expect(message).toContain('read');
  });

  /**
   * A contended write is a WAIT, not a breakage, and it must not be confused
   * with the shell tool's wall-clock timeout — different subject, different
   * remedy.
   */
  it('keeps a blocked write apart from a drifted one and from a failed replace', () => {
    const codes = WRITE_PATH_REASONS.map((reason) => createSafeToolError(reason).code);
    expect(new Set(codes).size).toBe(WRITE_PATH_REASONS.length);
  });

  /**
   * The whole point of the atomic path is that a failed rename leaves the
   * original file intact, so the sentence must SAY the original is unchanged —
   * otherwise the model retries destructively or reports data loss that did not
   * happen.
   */
  it('says the original survived a failed replacement', () => {
    expect(createSafeToolError('write_not_replaced').message.toLowerCase()).toContain('unchanged');
  });

  it('admits the new refusals through the canonical-pair guard', () => {
    for (const reason of WRITE_PATH_REASONS) {
      expect(readSafeToolError(createSafeToolError(reason))).not.toBeNull();
    }
  });

  it('still refuses a forged near-miss of a write-path refusal', () => {
    const authored = createSafeToolError('file_changed_since_read');
    expect(
      readSafeToolError({ ...authored, message: `${authored.message} /Users/casey` })
    ).toBeNull();
  });

  it('keeps every catalog message distinct', () => {
    const all = Object.values(SAFE_TOOL_ERROR_DEFINITIONS).map((entry) => entry.message);
    expect(new Set(all).size).toBe(all.length);
  });
});
