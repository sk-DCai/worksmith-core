import { z } from 'zod';
import { RUNTIME_LIMITS, runtimeIdSchema, serializedByteLength } from './limits.js';
import { type UIMessageChunk, uiMessageChunkSchema } from './ui-message-chunk.js';

const activePartSchema = z
  .object({ id: runtimeIdSchema, kind: z.enum(['text', 'reasoning']) })
  .strict();
const toolApprovalSchema = z
  .object({ id: runtimeIdSchema, decision: z.enum(['pending', 'approved', 'denied']) })
  .strict();
const activeToolSchema = z
  .object({
    toolCallId: runtimeIdSchema,
    state: z.enum(['streaming-input', 'awaiting-output', 'preliminary-output']),
    approval: toolApprovalSchema.nullable(),
  })
  .strict()
  .superRefine(({ approval, state }, context) => {
    if (state === 'streaming-input' && approval !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approval'],
        message: 'Streaming tool input cannot have approval state',
      });
    }
    if (
      state === 'preliminary-output' &&
      approval?.decision !== undefined &&
      approval.decision !== 'approved'
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approval'],
        message: 'Preliminary output contradicts approval state',
      });
    }
  });

export const uiMessageLifecycleStateSchema = z
  .object({
    started: z.boolean(),
    stepOpen: z.boolean(),
    terminal: z.boolean(),
    lastAppend: z.enum(['none', 'approval-request', 'other']),
    activeParts: z.array(activePartSchema).max(RUNTIME_LIMITS.jsonArrayItems),
    activeTools: z.array(activeToolSchema).max(RUNTIME_LIMITS.jsonArrayItems),
  })
  .strict()
  .superRefine((state, context) => {
    if (
      !state.started &&
      (state.stepOpen ||
        state.terminal ||
        state.lastAppend !== 'none' ||
        state.activeParts.length > 0 ||
        state.activeTools.length > 0)
    ) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Unstarted lifecycle has state' });
    }
    if (!state.stepOpen && (state.activeParts.length > 0 || state.activeTools.length > 0)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Closed step has active state' });
    }
    if (
      state.terminal &&
      (state.stepOpen || state.activeParts.length > 0 || state.activeTools.length > 0)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Terminal lifecycle is not closed',
      });
    }
    if (new Set(state.activeParts.map(({ id }) => id)).size !== state.activeParts.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeParts'],
        message: 'Duplicate part',
      });
    }
    if (
      new Set(state.activeTools.map(({ toolCallId }) => toolCallId)).size !==
      state.activeTools.length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeTools'],
        message: 'Duplicate tool',
      });
    }
    const approvals = state.activeTools.flatMap(({ approval }) =>
      approval === null ? [] : [approval.id]
    );
    if (new Set(approvals).size !== approvals.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeTools'],
        message: 'Duplicate approval',
      });
    }
    if (
      state.lastAppend === 'approval-request' &&
      !state.activeTools.some(({ approval }) => approval?.decision === 'pending')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lastAppend'],
        message: 'Approval request marker has no pending approval',
      });
    }
  });
export type UIMessageLifecycleState = z.infer<typeof uiMessageLifecycleStateSchema>;

export type UIMessageLifecycleTransition =
  | { readonly success: true; readonly state: UIMessageLifecycleState }
  | { readonly success: false; readonly reason: string };

export const initialUIMessageLifecycleState = (): UIMessageLifecycleState => ({
  started: false,
  stepOpen: false,
  terminal: false,
  lastAppend: 'none',
  activeParts: [],
  activeTools: [],
});

const failed = (reason: string): UIMessageLifecycleTransition => ({ success: false, reason });

export function hasPendingToolApproval(state: UIMessageLifecycleState): boolean {
  return (
    state.lastAppend === 'approval-request' &&
    state.activeTools.some(({ approval }) => approval?.decision === 'pending')
  );
}

export function transitionUIMessageLifecycle(
  inputState: UIMessageLifecycleState,
  inputChunk: UIMessageChunk
): UIMessageLifecycleTransition {
  const stateResult = uiMessageLifecycleStateSchema.safeParse(inputState);
  const chunkResult = uiMessageChunkSchema.safeParse(inputChunk);
  if (!stateResult.success || !chunkResult.success)
    return failed('Lifecycle input shape is invalid');
  const state = stateResult.data;
  const chunk = chunkResult.data;
  if (state.terminal) return failed('Chunk appears after terminal chunk');
  if (!state.started && chunk.type !== 'start')
    return failed('Chunk sequence must begin with start');
  const activeParts = [...state.activeParts];
  const activeTools = state.activeTools.map((tool) => ({
    ...tool,
    approval: tool.approval === null ? null : { ...tool.approval },
  }));
  const next = (changes: Partial<UIMessageLifecycleState> = {}): UIMessageLifecycleTransition => ({
    success: true,
    state: uiMessageLifecycleStateSchema.parse({
      ...state,
      activeParts,
      activeTools,
      lastAppend: chunk.type === 'tool-approval-request' ? 'approval-request' : 'other',
      ...changes,
    }),
  });
  const requireStep = (kind: string): UIMessageLifecycleTransition | null =>
    state.stepOpen ? null : failed(`${kind} appears outside an open step`);
  const part = (kind: 'text' | 'reasoning', phase: 'start' | 'delta' | 'end', id: string) => {
    const stepFailure = requireStep(`${kind} part`);
    if (stepFailure) return stepFailure;
    const index = activeParts.findIndex((candidate) => candidate.id === id);
    if (phase === 'start') {
      if (index >= 0) return failed(`Duplicate ${kind} start`);
      if (activeParts.length >= RUNTIME_LIMITS.jsonArrayItems)
        return failed('Too many active parts');
      activeParts.push({ id, kind });
      return next();
    }
    if (index < 0 || activeParts[index]?.kind !== kind) {
      return failed(`${kind} ${phase} has no matching start`);
    }
    if (phase === 'end') activeParts.splice(index, 1);
    return next();
  };
  const toolIndex = (toolCallId: string) =>
    activeTools.findIndex((tool) => tool.toolCallId === toolCallId);
  const removeTool = (index: number) => {
    activeTools.splice(index, 1);
    return next();
  };

  switch (chunk.type) {
    case 'start':
      return state.started ? failed('Duplicate message start') : next({ started: true });
    case 'start-step':
      return state.stepOpen ? failed('Step already open') : next({ stepOpen: true });
    case 'finish-step':
      if (!state.stepOpen) return failed('No step is open');
      if (activeParts.length > 0) return failed('Step ended with open parts');
      if (activeTools.length > 0) return failed('Step ended with unclosed tool or approval state');
      return next({ stepOpen: false });
    case 'text-start':
      return part('text', 'start', chunk.id);
    case 'text-delta':
      return part('text', 'delta', chunk.id);
    case 'text-end':
      return part('text', 'end', chunk.id);
    case 'reasoning-start':
      return part('reasoning', 'start', chunk.id);
    case 'reasoning-delta':
      return part('reasoning', 'delta', chunk.id);
    case 'reasoning-end':
      return part('reasoning', 'end', chunk.id);
    case 'tool-input-start': {
      const stepFailure = requireStep('Tool input');
      if (stepFailure) return stepFailure;
      if (toolIndex(chunk.toolCallId) >= 0) return failed('Duplicate tool input start');
      if (activeTools.length >= RUNTIME_LIMITS.jsonArrayItems)
        return failed('Too many active tools');
      activeTools.push({ toolCallId: chunk.toolCallId, state: 'streaming-input', approval: null });
      return next();
    }
    case 'tool-input-delta': {
      const stepFailure = requireStep('Tool input');
      if (stepFailure) return stepFailure;
      const tool = activeTools[toolIndex(chunk.toolCallId)];
      return tool?.state === 'streaming-input'
        ? next()
        : failed('Tool input delta has no matching start');
    }
    case 'tool-input-available': {
      const stepFailure = requireStep('Tool input');
      if (stepFailure) return stepFailure;
      const index = toolIndex(chunk.toolCallId);
      if (index >= 0 && activeTools[index]?.state !== 'streaming-input') {
        return failed('Tool input is already closed');
      }
      const tool = {
        toolCallId: chunk.toolCallId,
        state: 'awaiting-output' as const,
        approval: null,
      };
      if (index >= 0) activeTools[index] = tool;
      else {
        if (activeTools.length >= RUNTIME_LIMITS.jsonArrayItems)
          return failed('Too many active tools');
        activeTools.push(tool);
      }
      return next();
    }
    case 'tool-input-error': {
      const stepFailure = requireStep('Tool input');
      if (stepFailure) return stepFailure;
      const index = toolIndex(chunk.toolCallId);
      if (index >= 0 && activeTools[index]?.state !== 'streaming-input') {
        return failed('Tool input is already closed');
      }
      return index < 0 ? next() : removeTool(index);
    }
    case 'tool-approval-request': {
      const stepFailure = requireStep('Tool approval');
      if (stepFailure) return stepFailure;
      const index = toolIndex(chunk.toolCallId);
      const tool = activeTools[index];
      if (tool?.state !== 'awaiting-output') return failed('Approval has no available tool input');
      if (
        tool.approval !== null ||
        activeTools.some(({ approval }) => approval?.id === chunk.approvalId)
      ) {
        return failed('Duplicate tool approval request');
      }
      activeTools[index] = { ...tool, approval: { id: chunk.approvalId, decision: 'pending' } };
      return next();
    }
    case 'tool-approval-response': {
      const stepFailure = requireStep('Tool approval');
      if (stepFailure) return stepFailure;
      const index = activeTools.findIndex(({ approval }) => approval?.id === chunk.approvalId);
      const tool = activeTools[index];
      if (tool?.approval?.decision !== 'pending') {
        return failed('Approval response has no matching request');
      }
      activeTools[index] = {
        ...tool,
        approval: { ...tool.approval, decision: chunk.approved ? 'approved' : 'denied' },
      };
      return next();
    }
    case 'tool-output-available':
    case 'tool-output-error':
    case 'tool-output-denied': {
      const stepFailure = requireStep('Tool output');
      if (stepFailure) return stepFailure;
      const index = toolIndex(chunk.toolCallId);
      const tool = activeTools[index];
      if (tool?.state !== 'awaiting-output' && tool?.state !== 'preliminary-output') {
        return failed('Tool output has no available tool input');
      }
      if (chunk.type === 'tool-output-denied') {
        return tool.approval?.decision === 'denied'
          ? removeTool(index)
          : failed('Denied output has no matching denied approval');
      }
      if (tool.approval?.decision === 'pending' || tool.approval?.decision === 'denied') {
        return failed('Tool output contradicts its approval state');
      }
      if (chunk.type === 'tool-output-available' && chunk.preliminary === true) {
        activeTools[index] = { ...tool, state: 'preliminary-output' };
        return next();
      }
      return removeTool(index);
    }
    case 'finish':
      if (state.stepOpen || activeParts.length > 0 || activeTools.length > 0) {
        return failed('Terminal chunk has an open part, step, tool, or approval');
      }
      if (chunk.finishReason === 'tool-calls') {
        return failed('Intermediate tool-call finish must be normalized away');
      }
      return next({ terminal: true, stepOpen: false, activeParts: [], activeTools: [] });
    case 'abort':
    case 'error':
      return next({ terminal: true, stepOpen: false, activeParts: [], activeTools: [] });
    default:
      return next();
  }
}

function validateChunks(
  chunks: readonly UIMessageChunk[],
  context: z.RefinementCtx,
  requireTerminal: boolean
): void {
  if (serializedByteLength(chunks) > RUNTIME_LIMITS.unacknowledgedBytes) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Chunk sequence is too large' });
    return;
  }
  let state = initialUIMessageLifecycleState();
  for (const [index, chunk] of chunks.entries()) {
    const transition = transitionUIMessageLifecycle(state, chunk);
    if (!transition.success) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: transition.reason });
      return;
    }
    state = transition.state;
  }
  if (requireTerminal && !state.terminal) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Chunk sequence has no terminal chunk',
    });
  }
}

export const uiMessageChunkLifecyclePrefixSchema = z
  .array(uiMessageChunkSchema)
  .min(1)
  .max(4_096)
  .superRefine((chunks, context) => validateChunks(chunks, context, false));

export const uiMessageChunkApprovalSuspensionSchema =
  uiMessageChunkLifecyclePrefixSchema.superRefine((chunks, context) => {
    if (chunks.at(-1)?.type !== 'tool-approval-request') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Approval suspension must end with a request',
      });
    }
  });

export const uiMessageChunkSequenceSchema = z
  .array(uiMessageChunkSchema)
  .min(1)
  .max(4_096)
  .superRefine((chunks, context) => validateChunks(chunks, context, true));
