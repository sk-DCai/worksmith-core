import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { sanitizeDurableModelValue } from '../../turn-loop/model-step-sanitizer.js';
import { CodeRunRefusedError, type CodeToolPort } from './code-port.js';
import { buildCodeTools } from './code-tools.js';

// TOOL-ERRORS-2: a refused code.run tells the model what happened and what to
// try next, with retryAllowed true only when the same call, unchanged, may work.
// Each case reads the result as the model does, through the durable sanitizer.

function tools(port: CodeToolPort): ToolSet {
  return buildCodeTools({
    port,
    maximumSeconds: 600,
    posture: () => 'full-access',
    enabled: true,
  });
}

function refusingRun(error: unknown): CodeToolPort {
  return {
    run: vi.fn(async () => {
      throw error;
    }),
    publish: vi.fn(async () => {
      throw error;
    }),
  };
}

async function modelSees(port: CodeToolPort, name: 'code.run' | 'code.publish', input: unknown) {
  const execute = tools(port)[name]?.execute;
  if (!execute) throw new Error('Missing tool');
  const result = await execute(input, { toolCallId: 'call-1', messages: [], context: undefined });
  return sanitizeDurableModelValue(result);
}

const RUN = { language: 'python', script: 'print(1)' } as const;

describe('each code.run refusal says why and what to try next', () => {
  it.each([
    [
      'runner_unavailable',
      false,
      "Code can't run in this job: the code runner is switched off or not working on this Mac, or this agent no longer has Full access. Nothing ran, and trying again won't help. Carry on without running code if you can; otherwise tell the person.",
    ],
    [
      'tree_unconfirmed',
      true,
      "Worksmith couldn't confirm that this job's earlier or current code has fully stopped, so no result is reported. Wait a moment, then run it once more; if this happens again, tell the person.",
    ],
    [
      'inputs_revoked',
      false,
      'Access to a folder this job uses was turned off, so it did not go ahead. Ask the person before trying again; do not work around it.',
    ],
    [
      'not_a_scratch_file',
      false,
      "Nothing ran: `path` must name a file that already exists in this job's scratch folder, relative to it (as filesChanged lists it), and not a link. Write the script under the scratch folder and run it from there, or pass the code inline as `script`.",
    ],
    [
      'too_many_files',
      false,
      'The script ran but changed more than 1,024 files in scratch, so its result is not reported and none of its files can be published. Change it to write fewer files per run (combine them, or split the work over several runs), then run it again.',
    ],
  ] as const)('%s', async (reason, retryAllowed, note) => {
    expect(await modelSees(refusingRun(new CodeRunRefusedError(reason)), 'code.run', RUN)).toEqual({
      ok: false,
      reason: 'refused',
      refusal: reason,
      retryAllowed,
      note,
    });
  });
});

describe('a failed first-use install says what kind of failure it was', () => {
  it.each([
    [
      'network',
      true,
      "Python and Node couldn't finish installing because the download kept failing, so nothing ran. Run code again in a minute: the installation picks up from what already downloaded. If it fails again, tell the person their internet connection may be down.",
    ],
    [
      'no_space',
      false,
      "Python and Node couldn't be installed because this Mac's disk is full, so nothing ran. Trying again won't help until space is freed: tell the person to free some disk space, then run code again.",
    ],
    [
      'file',
      false,
      "Python and Node couldn't be installed because Worksmith couldn't write to its tools folder on this Mac, so nothing ran. Trying again won't help: tell the person.",
    ],
  ] as const)('%s', async (installFailure, retryAllowed, note) => {
    const refusal = new CodeRunRefusedError('toolchain_unavailable', installFailure);
    expect(await modelSees(refusingRun(refusal), 'code.run', RUN)).toEqual({
      ok: false,
      reason: 'refused',
      refusal: 'toolchain_unavailable',
      installFailure,
      retryAllowed,
      note,
    });
  });
});

// PUBLISH-REFUSAL-1: a workbook that can't be prepared fails the same way on every
// retry, so it is not the generic "may retry" refusal.
describe('a code.publish refusal with a known cause says why and what to try next', () => {
  it('workbook_not_prepared', async () => {
    const refusal = new CodeRunRefusedError('workbook_not_prepared');
    const publish = { path: 'out/leads.xlsx', target: '/granted/Leads by Region.xlsx' };
    expect(await modelSees(refusingRun(refusal), 'code.publish', publish)).toEqual({
      ok: false,
      reason: 'refused',
      refusal: 'workbook_not_prepared',
      retryAllowed: false,
      note: "Nothing was published: Worksmith couldn't open this workbook to recalculate its formulas, and publishing the same file again fails the same way. Check the script saved a valid .xlsx, build it again more simply and publish the new file, or write the workbook with fs.write_sheet. If neither works, tell the person.",
    });
  });
});

describe('invalid code tool arguments name the argument, never its value', () => {
  it('names the failing path for code.publish', async () => {
    const narrowed = z.object({ path: z.string().regex(/^[a-z]+$/u) }).strict();
    const failure = narrowed.safeParse({ path: 'Private Invoice 42.xlsx' });
    if (failure.success) throw new Error('fixture');
    const seen = await modelSees(refusingRun(failure.error), 'code.publish', {
      path: 'Private Invoice 42.xlsx',
      target: '/granted/invoices/april.xlsx',
    });
    expect(seen).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      invalidArguments: ['path'],
      note: 'Nothing was published: these arguments are invalid: `path`. Fix them and call again.',
    });
    expect(JSON.stringify(seen)).not.toContain('Private Invoice');
  });

  it('names an array element and says our own rule, for code.run', async () => {
    const schema = z.object({
      args: z.array(z.string().max(3)),
      path: z.string().refine(() => false, {
        message:
          'Must be a path relative to the scratch folder: no leading `/`, no `\\`, no control characters and no empty, `.` or `..` parts.',
      }),
    });
    const failure = schema.safeParse({ args: ['ok', 'bookings-2026'], path: '/Users/x/a.py' });
    if (failure.success) throw new Error('fixture');
    const seen = await modelSees(refusingRun(failure.error), 'code.run', RUN);
    expect(seen).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      invalidArguments: ['args.1', 'path'],
      note: 'Nothing ran: these arguments are invalid: `args.1`, `path`. Must be a path relative to the scratch folder: no leading `/`, no `\\`, no control characters and no empty, `.` or `..` parts. Fix them and call again.',
    });
    expect(JSON.stringify(seen)).not.toContain('bookings-2026');
  });
});
