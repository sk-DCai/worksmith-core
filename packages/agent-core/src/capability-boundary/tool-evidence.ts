// These local boundary types graduate to @worksmith/capability-protocol later.
export type ToolEvidenceSummaryKind =
  | 'message'
  | 'tool_trace'
  | 'file_event'
  | 'artifact'
  | 'command_run'
  | 'saas_object';

export type ToolEvidenceEntityTypeHint =
  | 'customer'
  | 'person'
  | 'deal'
  | 'product'
  | 'campaign'
  | 'document'
  | 'channel'
  | 'app'
  | 'concept'
  | 'file';

export interface ToolEvidenceEntityMention {
  readonly text: string;
  readonly typeHint?: ToolEvidenceEntityTypeHint;
}

export interface ToolResultEvidenceSummary {
  readonly title: string;
  readonly text: string;
  readonly kind?: ToolEvidenceSummaryKind;
  readonly paths?: readonly string[];
  readonly apps?: readonly string[];
  readonly externalIds?: readonly string[];
  readonly entityMentions?: readonly ToolEvidenceEntityMention[];
}

export type ToolResultSummarizer<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  output: TOutput
) => ToolResultEvidenceSummary | null | undefined;

const TOOL_RESULT_SUMMARIZER_PROPERTY = Symbol.for('worksmith.tool.summarize-result');

export function attachToolResultSummarizer<
  TTool extends object,
  TInput = unknown,
  TOutput = unknown,
>(tool: TTool, summarizer: ToolResultSummarizer<TInput, TOutput> | undefined): TTool {
  if (summarizer === undefined) return tool;
  return Object.defineProperty({ ...tool }, TOOL_RESULT_SUMMARIZER_PROPERTY, {
    value: summarizer,
    enumerable: false,
    configurable: false,
  }) as TTool;
}

export function getToolResultSummarizer(tool: unknown): ToolResultSummarizer | undefined {
  if ((typeof tool !== 'object' && typeof tool !== 'function') || tool === null) {
    return undefined;
  }
  const value = (tool as Record<symbol, unknown>)[TOOL_RESULT_SUMMARIZER_PROPERTY];
  return typeof value === 'function' ? (value as ToolResultSummarizer) : undefined;
}
