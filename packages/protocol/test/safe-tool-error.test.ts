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

  /**
   * A directory listing fails in ways a file read cannot, and flattening them
   * back together would re-create F-03 one tool later. "No such folder." tells
   * the model to look elsewhere; "That path is not a folder." tells it to read
   * the path instead; a refused open tells it neither and is the user's problem.
   */
  it('keeps the listing failures apart from the file failures', () => {
    const listing = (['directory_not_found', 'not_a_directory', 'list_denied'] as const).map(
      (reason) => createSafeToolError(reason).message
    );
    const file = (['not_found', 'not_a_file', 'read_failed'] as const).map(
      (reason) => createSafeToolError(reason).message
    );

    expect(new Set([...listing, ...file]).size).toBe(6);
    expect(createSafeToolError('not_a_directory').code).toBe('not_a_directory');
  });

  /**
   * A search that says what went wrong can be retried; one that says "No such
   * file." about a folder, or nothing at all about a missing argument, sends
   * the model round the same failing call again. `invalid_input` is a distinct
   * CODE rather than a reused `io_error` because nothing went wrong on disk —
   * the fix is in the call, and only the code says which side is at fault.
   */
  it('keeps a malformed search call apart from a failed one', () => {
    expect(createSafeToolError('search_needs_a_pattern')).toEqual({
      kind: SAFE_TOOL_ERROR_KIND,
      code: 'invalid_input',
      message:
        'Say what to search for: text to find inside the files, a file-name pattern, or both.',
    });
    expect(createSafeToolError('search_failed').code).toBe('io_error');
    expect(createSafeToolError('search_failed').message).not.toBe(
      createSafeToolError('list_failed').message
    );
  });

  it('calls the product persona a bot in every authored refusal', () => {
    expect(
      Object.values(SAFE_TOOL_ERROR_DEFINITIONS)
        .map((entry) => entry.message)
        .join(' ')
    ).not.toMatch(/\bagent\b/iu);
    expect(createSafeToolError('out_of_grant').message).toContain('this bot');
  });

  it('normalizes the exact older wording in saved checkpoints without accepting arbitrary copy', () => {
    const current = createSafeToolError('out_of_grant');
    const legacy = { ...current, message: current.message.replace('this bot', 'this agent') };
    expect(readSafeToolError(legacy)).toEqual(current);
    expect(readSafeToolError({ ...legacy, message: `${legacy.message} Extra advice.` })).toBeNull();
    expect(readSafeToolError({ ...legacy, code: 'io_error' })).toBeNull();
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

  /**
   * A command fails in five ways that imply five different next moves: pick a
   * different program, fix the arguments, stop sending shell text, narrow the
   * work so it finishes, or read the output and react to what the program said.
   * Folding them into one `io_error` sentence would be F-03 one tool later.
   */
  it('keeps every command failure distinguishable', () => {
    const reasons = [
      'command_not_allowed',
      'command_arguments_not_allowed',
      'command_is_not_a_shell',
      'command_timed_out',
      'command_failed',
      'command_not_installed',
      'command_start_failed',
    ] as const;
    const messages = reasons.map((reason) => createSafeToolError(reason).message);

    expect(new Set(messages).size).toBe(reasons.length);
    expect(messages.every((message) => message.length > 0)).toBe(true);
    // A refused command is a malformed CALL; a timeout and a non-zero exit are
    // not, and the code has to say which so the model knows whether to retry.
    expect(createSafeToolError('command_not_allowed').code).toBe('invalid_input');
    expect(createSafeToolError('command_timed_out').code).toBe('timed_out');
    expect(createSafeToolError('command_failed').code).toBe('command_failed');
    expect(createSafeToolError('command_not_installed').code).toBe('not_found');
  });

  /**
   * F-03, one surface further out. A connected app reached through the
   * capability facade fails in four ways that imply four different next moves:
   * the app could not be reached (stop and tell the user), the capability does
   * not exist (search again), the arguments were wrong (fix them and retry),
   * and the app ran the step and refused it (its own answer is the reason).
   * Collapsing any pair of them leaves the model guessing which side is at
   * fault.
   */
  it('keeps the four capability failures distinguishable', () => {
    const reasons = [
      'capability_source_unreachable',
      'capability_unknown',
      'capability_arguments_invalid',
      'capability_failed',
    ] as const;
    const errors = reasons.map((reason) => createSafeToolError(reason));

    expect(new Set(errors.map((error) => error.message)).size).toBe(4);
    expect(new Set(errors.map((error) => error.code)).size).toBe(4);
  });

  /**
   * `capability_failed` is its own CODE and not `command_failed`: a command's
   * refusal is a process exit status and a capability's is a remote app's
   * answer, and the enum is the only place that distinction is legible to
   * anything reading the shape rather than the sentence.
   */
  it('gives a capability refusal its own code, apart from a command failure', () => {
    expect(createSafeToolError('capability_failed').code).toBe('capability_failed');
    expect(createSafeToolError('command_failed').code).toBe('command_failed');
  });

  /**
   * The user-facing vocabulary for this whole area is "connected app". The
   * approval-card ban on the three-letter protocol name (agent-core
   * BANNED_SUMMARY_VOCABULARY) exists because it means nothing to the person
   * reading, and an error message is read by exactly the same person.
   */
  it('never names the transport protocol in a capability failure', () => {
    const messages = [
      'capability_source_unreachable',
      'capability_unknown',
      'capability_arguments_invalid',
      'capability_failed',
    ].map((reason) =>
      createSafeToolError(reason as Parameters<typeof createSafeToolError>[0]).message.toLowerCase()
    );

    for (const message of messages) {
      expect(message).not.toContain('mcp');
      expect(message).not.toContain('server');
    }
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
