import {
  createSafeToolError,
  SAFE_TOOL_ERROR_DEFINITIONS,
  type SafeToolErrorReason,
} from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import { nextStepForToolFailure } from '../tool-failure-next-steps.js';

// FALLBACK-SAVE-1 (CX-1215, CL-1719): four saves into a folder macOS would not
// let it write to reached the model with "Save it in another granted folder, or
// tell the person". It saved the workbook, then asked the person what to do
// about the website, though its own folder was writable. The next step now
// leads with finishing the save somewhere permitted; asking is the fallback.
describe('the next step after a refused save', () => {
  const failure = { ok: false, error: createSafeToolError('write_denied') };
  const step = nextStepForToolFailure(failure);

  it('keeps the public error unchanged', () => {
    expect(failure.error.code).toBe('io_error');
    expect(failure.error.message).toBe('This Mac refused to let the file be saved there.');
  });

  it('leads with saving somewhere this agent may write, then saying where and why', () => {
    expect(step).toMatch(/^Retrying will not help\. Save it somewhere this agent may still write/);
    expect(step).toContain('finish the rest of the work');
    expect(step).toContain('tell the person where it went and why');
  });

  it('asks the person only when nothing granted can be written', () => {
    expect(step).toMatch(/Ask only if no granted folder can be written\.$/);
    expect(step).not.toContain('or tell the person macOS blocked the save');
  });
});

const stepFor = (reason: SafeToolErrorReason) =>
  nextStepForToolFailure({ ok: false, error: createSafeToolError(reason) });

// NEXT-STEPS-2 (CL-1751): the same equal-choice shape remained on other
// failures, and live runs asked instead of finishing (CX-1215, CL-1700). Each
// of these now leads with the permitted route, tells the person after, and
// asks only when nothing permitted is left.
describe('after other failures with a permitted route, the agent carries on first', () => {
  it.each([
    [
      'read_denied',
      /^Retrying will not help\. Use the same information from a granted folder if a copy is there, carry on with the rest of the work, then tell the person which file macOS blocked\./,
    ],
    [
      'list_denied',
      /^Retrying will not help\. Use another granted folder if what you need is there, carry on with the rest of the work, then tell the person which folder macOS blocked\./,
    ],
    [
      'write_failed',
      /^Nothing shows the call was wrong\. Try once more; if it fails again, save it in another granted folder this agent may write, finish the rest of the work, then tell the person where it went and why\./,
    ],
    [
      'list_failed',
      /^Try once more; if it fails again, carry on with what you can reach in other granted folders, then tell the person which folder could not be listed\./,
    ],
    [
      'write_not_replaced',
      /^The original is intact\. Try once more; if it fails again, save it under a new name, finish the rest of the work, then tell the person the new name and that the original is unchanged\./,
    ],
    [
      'command_start_failed',
      /^Try once more; if it fails again, do the work with a different tool, then tell the person the program would not start\./,
    ],
    [
      'fetch_request_failed',
      /^Try once more; if it fails again, the site may be down: use a different site with the same information, then tell the person which site failed\./,
    ],
    [
      'tool_failed',
      /^Nothing shows the call itself was wrong\. Try it once more; if it fails again, take a different route to the same result, then tell the person what did not work\./,
    ],
  ] as const)('%s leads with the permitted route and asks last', (reason, lead) => {
    const step = stepFor(reason);
    expect(step).toMatch(lead);
    expect(step).toMatch(/ Ask only if [^.]+\.$/);
  });

  it('keeps each public error unchanged', () => {
    expect(createSafeToolError('read_denied')).toMatchObject({
      code: 'io_error',
      message: 'This Mac refused access to that file.',
    });
    expect(createSafeToolError('list_denied')).toMatchObject({
      code: 'io_error',
      message: 'Access to that folder was refused.',
    });
    expect(createSafeToolError('write_failed')).toMatchObject({
      code: 'io_error',
      message: 'The file could not be saved.',
    });
  });

  it('never offers telling the person as an equal choice beside a permitted route', () => {
    const reasons = Object.keys(SAFE_TOOL_ERROR_DEFINITIONS) as SafeToolErrorReason[];
    for (const reason of reasons) {
      const step = stepFor(reason) ?? '';
      expect(step, reason).not.toMatch(/\bor tell the person\b/);
      expect(step, reason).not.toMatch(/Tell the person [^.]*, or /);
    }
  });

  it('leaves the real dead ends as they were', () => {
    expect(stepFor('write_no_space')).toBe(
      'Retrying will not help until space is freed. Tell the person the disk is full.'
    );
    expect(stepFor('document_unreadable')).toBe(
      'Retrying will not help. Tell the person, and ask for a copy that opens without a password.'
    );
  });
});
