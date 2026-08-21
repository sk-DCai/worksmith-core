import type { ModelMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  loadedToolNamesFromSteps,
  prepareStepMessages,
  selectTaskActiveToolNames,
} from '../prepare-task-step.js';

function toolLoadStep(loadedNames: readonly string[]): unknown {
  return {
    toolCalls: [{ toolName: 'tool_load', toolCallId: 'call_load_1' }],
    toolResults: [
      {
        toolName: 'tool_load',
        toolCallId: 'call_load_1',
        output: {
          outcome: 'ok',
          modelVisible: {
            descriptors: loadedNames.map((name) => ({
              name,
              description: `desc for ${name}`,
              display: { title: name },
            })),
            missing: [],
          },
          refs: [],
          durationMs: 1,
        },
      },
    ],
  };
}

describe('loadedToolNamesFromSteps', () => {
  it('extracts loaded tool names from the tool_load result envelope', () => {
    expect(loadedToolNamesFromSteps([toolLoadStep(['write_file'])])).toEqual(['write_file']);
  });

  it('does not promote tools from a tool_search result', () => {
    const searchStep = {
      toolCalls: [{ toolName: 'tool_search', toolCallId: 'call_search_1' }],
      toolResults: [
        {
          toolName: 'tool_search',
          output: { matches: [{ name: 'write_file' }] },
        },
      ],
    };
    expect(loadedToolNamesFromSteps([searchStep])).toEqual([]);
  });

  it('extracts multiple loaded names from one tool_load result', () => {
    expect(loadedToolNamesFromSteps([toolLoadStep(['write_file', 'edit_file'])]).sort()).toEqual([
      'edit_file',
      'write_file',
    ]);
  });

  it('ignores malformed entries', () => {
    expect(loadedToolNamesFromSteps([null, {}, { toolResults: 'x' }])).toEqual([]);
  });
});

describe('selectTaskActiveToolNames', () => {
  const available = ['tool_search', 'tool_load', 'write_file', 'edit_file'];

  it('excludes a non-initial tool until it has been loaded', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: available,
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toContain('tool_search');
    expect(active).toContain('tool_load');
    expect(active).not.toContain('write_file');
  });

  it('includes a tool once it has been loaded', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: available,
      stepNumber: 1,
      priorToolNames: ['tool_search', 'tool_load'],
      loadedToolNames: loadedToolNamesFromSteps([toolLoadStep(['write_file'])]),
    });
    expect(active).toContain('write_file');
    expect(active).not.toContain('edit_file');
  });

  /*
   * The fs tools are never disclosed progressively — the W3 composition ships
   * no tool_search/tool_load, so an fs tool that failed to reach the active set
   * would be one the model could never call.
   *
   * Read what these next five cases can and cannot prove. They pin the ANSWER
   * for a fixed list of names, so each one caught its own tool and none of them
   * could ever have caught the tool added after it — which is how
   * `fs.write_sheet` walked past all of them (F-76). They are kept because a
   * regression that made these names unreachable would still be a defect worth
   * failing on, not because they guard the class.
   *
   * What guards the class is two things neither of these is: the mechanism rule
   * in the describe below, and the derived assertion in
   * `apps/desktop/.../run-gate-runtime.test.ts`, which takes both sides of its
   * comparison from the production composition and so has no list to forget.
   */
  it('keeps every shipped fs tool active from the first step', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['fs.read', 'fs.write', 'fs.edit', 'fs.list', 'fs.search'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['fs.read', 'fs.write', 'fs.edit', 'fs.list', 'fs.search']);
  });

  /**
   * `shell.run` is gated hard, and being gated is not the same as being
   * reachable: the active-tool set is filtered on EVERY step, so a tool the
   * composition builds but this list omits is one the model never sees.
   */
  it('keeps the command tool active from the first step', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['fs.read', 'shell.run'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['fs.read', 'shell.run']);
  });

  /**
   * The two capability tools are the whole model-facing surface of every
   * connected app, so omitting them here would make every connected app
   * unreachable at once. There is no `tool_search` in the local composition, so
   * nothing else can ever turn them on mid-run.
   */
  it('keeps both capability tools active from the first step', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['search_capabilities', 'execute_capability'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['search_capabilities', 'execute_capability']);
  });

  it('keeps the fetch tool active from the first step', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['fs.read', 'web.fetch'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['fs.read', 'web.fetch']);
  });

  it('keeps the spreadsheet author active from the first step', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['fs.write', 'fs.write_sheet'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['fs.write', 'fs.write_sheet']);
  });
});

/*
 * F-76, and the six defects before it that share its shape. Every test above
 * names ONE tool and asserts it survives — which is the shape of the bug, not
 * the shape of a fix: each was written after a live drive found that tool
 * inert, and none of them could say anything about the tool added next.
 * `fs.write_sheet` was added next.
 *
 * The rule below is about the MECHANISM instead of the membership. Withholding
 * a tool is deferral only if something can later hand it over; the only two
 * things that can are `tool_search` and `tool_load`, and neither has ever been
 * built in this codebase (see the F-27 note in default-prompt-builder.ts — the
 * system prompt now tells the model outright that the listed tools are the only
 * ones that exist). Absent them, filtering is not deferral, it is deletion: the
 * filter runs on every step, nothing can add a name back, and the omission is
 * permanent and silent. So the allow-lists apply only where they can mean what
 * they say.
 */
describe('progressive disclosure applies only where it can be undone', () => {
  it('withholds a deferred tool while the mechanism to load it is wired', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['tool_search', 'tool_load', 'write_file'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).not.toContain('write_file');
  });

  /**
   * The structural fix. A composition with no `tool_load` cannot un-defer
   * anything, so it defers nothing — and a tool it registers can no longer go
   * missing from the model's schema because a name list upstream never learned
   * about it. This is what makes the next tool reachable by construction.
   */
  it('withholds nothing when no mechanism could ever hand the tool over', () => {
    const shipped = ['fs.read', 'fs.write_sheet', 'shell.run', 'some.tool.added.next.year'];
    const active = selectTaskActiveToolNames({
      availableToolNames: shipped,
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(shipped);
  });

  /** Neither half of the mechanism alone is a reason to start deferring. */
  it('still defers when only tool_load is wired', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['tool_load', 'fs.read', 'write_file'],
      stepNumber: 0,
      priorToolNames: [],
      loadedToolNames: [],
    });
    expect(active).toEqual(['tool_load', 'fs.read']);
  });

  /** Nothing here rehabilitates a retired tool, mechanism or no mechanism. */
  it('drops a deprecated tool whether or not the mechanism is wired', () => {
    for (const extra of [[], ['tool_load']]) {
      expect(
        selectTaskActiveToolNames({
          availableToolNames: [...extra, 'fs.read', 'COMPOSIO_CONNECT_APP'],
          stepNumber: 0,
          priorToolNames: [],
          loadedToolNames: [],
        })
      ).not.toContain('COMPOSIO_CONNECT_APP');
    }
  });

  /** And the once-per-run hook tools still retire after their first use. */
  it('retires a repeat-hook tool after its first call with no mechanism wired', () => {
    const active = selectTaskActiveToolNames({
      availableToolNames: ['fs.read', 'request_user_input'],
      stepNumber: 1,
      priorToolNames: ['request_user_input'],
      loadedToolNames: [],
    });
    expect(active).toEqual(['fs.read']);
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
