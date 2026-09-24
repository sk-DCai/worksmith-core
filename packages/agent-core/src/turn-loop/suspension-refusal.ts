import type { ToolSet } from 'ai';
import type { Suspension } from './types.js';

/** What a tool call returns while its run is suspended (L2-3). Model-visible, never thrown. */
export const SUSPENDED_TOOL_REFUSAL = {
  ok: false,
  error: {
    code: 'run_suspended',
    message: 'This run is waiting on the person, so no tool can run until it resumes.',
  },
} as const;

/**
 * Refuse tool calls at execution while the run is suspended. This replaced
 * emptying `activeTools`, which changed the tool definitions a step sent (L2-3):
 * the definitions stay constant and the refusal happens where the effect would.
 * Every own property, gate metadata included, is kept on the wrapped tool.
 */
export function refuseToolsWhileSuspended(tools: ToolSet, suspension: Suspension): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const execute = definition.execute;
      if (execute === undefined) return [name, definition];
      const guarded = Object.defineProperties(
        { ...definition },
        Object.getOwnPropertyDescriptors(definition)
      );
      guarded.execute = async (input, options) =>
        (await suspension.isSuspended()) ? SUSPENDED_TOOL_REFUSAL : execute(input, options);
      return [name, guarded];
    })
  );
}
