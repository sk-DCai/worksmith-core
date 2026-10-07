import type { ToolEffectExecutionContext } from './types.js';

export const toolEffectExecutionContextKey: unique symbol = Symbol(
  'worksmith.toolEffectExecutionContext'
);

export interface ToolEffectExecuteOptions {
  readonly [toolEffectExecutionContextKey]?: ToolEffectExecutionContext;
}

export function getToolEffectExecutionContext(options: unknown): ToolEffectExecutionContext | null {
  if (options === null || typeof options !== 'object') return null;
  const context = (options as ToolEffectExecuteOptions)[toolEffectExecutionContextKey];
  return context?.providerIdempotencyKey ? context : null;
}

export function withToolEffectExecutionContext(
  options: unknown,
  context: ToolEffectExecutionContext | undefined
): unknown {
  if (context === undefined) return options;
  const base = options !== null && typeof options === 'object' ? options : {};
  return { ...base, [toolEffectExecutionContextKey]: context };
}
