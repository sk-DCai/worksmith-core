// The opt-in contract that lets an app-authored tool refusal survive the
// durable sanitizer. It is only worth anything if it CANNOT be forged: the
// marker alone must not admit provider text.

import { describe, expect, it } from 'vitest';
import {
  createSafeToolError,
  readSafeToolError,
  SAFE_TOOL_ERROR_DEFINITIONS,
  SAFE_TOOL_ERROR_KIND,
} from '../src/index.js';

describe('createSafeToolError', () => {
  it('builds the marked, canonical failure for a catalog reason', () => {
    expect(createSafeToolError('not_found')).toEqual({
      kind: SAFE_TOOL_ERROR_KIND,
      code: 'not_found',
      message: 'No such file.',
    });
  });

  it('keeps three io_error situations distinguishable', () => {
    const messages = (['read_failed', 'write_failed', 'stat_failed'] as const).map(
      (reason) => createSafeToolError(reason).message
    );

    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(3);
  });

  it('round-trips every catalog entry through the validator', () => {
    for (const reason of Object.keys(
      SAFE_TOOL_ERROR_DEFINITIONS
    ) as readonly (keyof typeof SAFE_TOOL_ERROR_DEFINITIONS)[]) {
      const error = createSafeToolError(reason);
      expect(readSafeToolError(error)).toEqual(error);
    }
  });
});

describe('readSafeToolError rejects anything not authored here', () => {
  it('rejects an unmarked error object', () => {
    expect(readSafeToolError({ code: 'not_found', message: 'No such file.' })).toBeNull();
  });

  it('rejects the marker carrying a message this repo never wrote', () => {
    expect(
      readSafeToolError({
        kind: SAFE_TOOL_ERROR_KIND,
        code: 'io_error',
        message: 'EACCES: permission denied, open /Users/tester/.ssh/id_rsa',
      })
    ).toBeNull();
  });

  it('rejects a canonical message paired with a code it does not belong to', () => {
    expect(
      readSafeToolError({
        kind: SAFE_TOOL_ERROR_KIND,
        code: 'out_of_grant',
        message: 'No such file.',
      })
    ).toBeNull();
  });

  it('rejects a canonical payload smuggling an extra property', () => {
    expect(
      readSafeToolError({
        ...createSafeToolError('not_found'),
        stack: 'Error: ENOENT\n    at /Users/tester/app.js:1:1',
      })
    ).toBeNull();
  });

  it('rejects a Node errno, a raw string, an Error, and nullish values', () => {
    expect(
      readSafeToolError({ code: 'ENOENT', message: 'ENOENT: no such file, open /Users/tester/x' })
    ).toBeNull();
    expect(readSafeToolError('No such file.')).toBeNull();
    expect(readSafeToolError(new Error('No such file.'))).toBeNull();
    expect(readSafeToolError(null)).toBeNull();
    expect(readSafeToolError(undefined)).toBeNull();
  });
});
