import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { prepareStepMessages, selectTaskActiveToolNames } from '../prepare-task-step.js';

/*
 * L2-3: the active-tool list is the registered list minus retired tools, and
 * it is a function of that list ALONE — no step number, no prior calls, no
 * loaded names — so every step of a turn sends the same tool definitions and
 * the provider's cached prompt prefix survives the whole turn. It also keeps
 * F-76's class closed by construction: a tool the composition registers can
 * never go missing from the model's schema because a name list forgot it.
 */
describe('selectTaskActiveToolNames', () => {
  it('offers every registered tool, including one added next year', () => {
    const shipped = ['fs.read', 'fs.write_sheet', 'shell.run', 'some.tool.added.next.year'];
    expect(selectTaskActiveToolNames({ availableToolNames: shipped })).toEqual(shipped);
  });

  it('keeps registry order, so the definitions reach the provider in a fixed order', () => {
    const shipped = ['web.fetch', 'fs.read', 'ask_user', 'skill.read'];
    expect(selectTaskActiveToolNames({ availableToolNames: shipped })).toEqual(shipped);
  });

  /** Nothing here rehabilitates a retired tool. */
  it('drops a deprecated tool', () => {
    expect(
      selectTaskActiveToolNames({ availableToolNames: ['fs.read', 'COMPOSIO_CONNECT_APP'] })
    ).toEqual(['fs.read']);
  });
});

// The step-boundary cut's trigger (plan §3.2-6; build-decisions §13, corrected
// 2026-08-20). Both directions are pinned, because the defect being fixed was
// wrong in both: it cut conversations that did not need it and left the ones
// that did.
describe('the step-boundary cut engages on token weight, not message count', () => {
  const chat = (count: number, text = 'hi'): readonly ModelMessage[] =>
    Array.from({ length: count }, (_unused, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: text,
    })) as ModelMessage[];

  it('leaves a long, light conversation entirely alone', () => {
    // 100 one-line exchanges. The old rule cut this to head 4 + tail 18 and
    // threw away 78 turns of the user's conversation to save a few hundred
    // tokens nobody was short of.
    const messages = chat(100);
    expect(prepareStepMessages(messages)).toEqual(messages);
  });

  it('cuts a heavy one of the SAME length it leaves a light one alone at', () => {
    // The isolation that makes this a claim about the trigger and not about the
    // count: both surfaces are 100 messages, past every count budget this
    // function has. Only their weight differs, and only the heavy one is cut.
    const light = chat(100);
    const heavy = chat(100, 'x'.repeat(4_000));
    expect(prepareStepMessages(light)).toEqual(light);
    expect(prepareStepMessages(heavy).length).toBeLessThan(heavy.length);
  });

  it('keeps a count BACKSTOP, because nothing here knows the model’s window', () => {
    // Demoted from the rule to a backstop, not deleted: a small-window model
    // would otherwise have no structural bound at all below 60K tokens, where
    // it used to have one at 18 messages. A capacity-aware trigger is W4's.
    const messages = chat(400);
    expect(prepareStepMessages(messages).length).toBeLessThan(messages.length);
    // And the backstop is exactly that — disabling it leaves the token trigger
    // in sole charge, which is what a caller that DOES know the window wants.
    expect(prepareStepMessages(messages, { messageCeiling: 0 })).toEqual(messages);
  });

  it('never cuts below the retention floor, whatever either measure says', () => {
    const messages = chat(10, 'x'.repeat(100_000));
    expect(prepareStepMessages(messages)).toEqual(messages);
  });
});
