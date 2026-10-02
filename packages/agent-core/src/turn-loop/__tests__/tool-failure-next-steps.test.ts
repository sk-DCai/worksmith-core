import { createSafeToolError } from '@worksmith/protocol';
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
