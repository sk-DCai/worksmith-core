import { describe, expect, it } from 'vitest';

import { loadedToolNamesFromSteps, selectTaskActiveToolNames } from '../prepare-task-step.js';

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

  /**
   * The fs tools are never disclosed progressively — the W3 composition ships
   * no tool_search/tool_load, so anything missing from the fs allow-list is
   * filtered out of the active set on every step and the model can never call
   * it. A tool added to `buildFsTools` but not here is silently unreachable.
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
});
