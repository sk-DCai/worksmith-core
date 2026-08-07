import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { assistantMessageIdFor } from '../assistant-message-id.js';

const assistant = (id: string): UIMessage => ({ id, role: 'assistant', parts: [] });

describe('assistantMessageIdFor', () => {
  it('derives the same id for the same run and step, so a replay reuses the row', async () => {
    const first = await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 2 });
    const second = await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 2 });
    expect(first).toBe(second);
    // A provider retry advances `generation`, never `stepIndex`; a crash-resume
    // re-dispatches the same committed checkpoint. Neither is an input here,
    // which is exactly why both re-derive the id the lost attempt would have had.
    expect(first).not.toBe('');
  });

  it('separates the steps of one run and the runs of one conversation', async () => {
    const stepZero = await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 0 });
    const stepOne = await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 1 });
    const otherRun = await assistantMessageIdFor({ runId: 'runtime-run-b', stepIndex: 0 });
    expect(new Set([stepZero, stepOne, otherRun]).size).toBe(3);
  });

  it('produces an id the runtime id contract accepts whatever the run id looks like', async () => {
    const id = await assistantMessageIdFor({
      runId: '/Users/someone/weird run id',
      stepIndex: 0,
    });
    expect(id).toMatch(/^assistant-msg-[0-9a-f]{32}$/u);
  });

  it('keeps the suspended message its identity when an approval resume continues it', async () => {
    // The resumed dispatch runs at the NEXT step index while continuing the
    // same message; deriving from the coordinate would have made it a second
    // row against `(agent_run_id, message_id)`.
    const suspended = await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 3 });
    const resumed = await assistantMessageIdFor({
      runId: 'runtime-run-a',
      stepIndex: 4,
      resumeUiMessage: assistant(suspended),
    });
    expect(resumed).toBe(suspended);
  });

  it('falls back to the coordinate when the seed carries no identity', async () => {
    // A checkpoint written before ids were assigned still resumes. It projected
    // nothing then, so adopting its empty id would only extend the silence.
    const resumed = await assistantMessageIdFor({
      runId: 'runtime-run-a',
      stepIndex: 4,
      resumeUiMessage: assistant(''),
    });
    expect(resumed).toBe(await assistantMessageIdFor({ runId: 'runtime-run-a', stepIndex: 4 }));
  });
});
