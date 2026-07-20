import { z } from 'zod';
import { generationSchema, runtimeIdSchema, uiSequenceSchema } from './limits.js';
import {
  type RunStreamEnvelope,
  runStatusSchema,
  runStreamEnvelopeSchema,
  terminalRunStatusSchema,
} from './run-contract.js';
import {
  hasPendingToolApproval,
  initialUIMessageLifecycleState,
  transitionUIMessageLifecycle,
  uiMessageLifecycleStateSchema,
} from './ui-message-lifecycle.js';

export const compactRunStreamStateSchema = z
  .object({
    runId: z.union([z.literal(''), runtimeIdSchema]),
    lastSequence: uiSequenceSchema.nullable(),
    generation: generationSchema,
    status: runStatusSchema,
    runTerminal: z.boolean(),
    ui: uiMessageLifecycleStateSchema,
  })
  .strict()
  .superRefine((state, context) => {
    if (state.lastSequence !== null && state.runId === '') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runId'],
        message: 'Run ID is missing',
      });
    }
    if (terminalRunStatusSchema.safeParse(state.status).success !== state.runTerminal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'Run terminality does not match status',
      });
    }
    if (state.runTerminal && !state.ui.terminal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ui'],
        message: 'Durable terminal requires terminal UI lifecycle',
      });
    }
    if (state.status === 'waiting_for_approval' && !hasPendingToolApproval(state.ui)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'Approval status requires an outstanding request',
      });
    }
  });
export type CompactRunStreamState = z.infer<typeof compactRunStreamStateSchema>;

export type CompactRunStreamTransition =
  | {
      readonly success: true;
      readonly disposition: 'applied' | 'ignored_duplicate';
      readonly state: CompactRunStreamState;
    }
  | { readonly success: false; readonly reason: string };

export const initialCompactRunStreamState = (): CompactRunStreamState => ({
  runId: '',
  lastSequence: null,
  generation: 0,
  status: 'queued',
  runTerminal: false,
  ui: initialUIMessageLifecycleState(),
});

const failed = (reason: string): CompactRunStreamTransition => ({ success: false, reason });

export function transitionCompactRunStreamState(
  inputState: CompactRunStreamState,
  inputEnvelope: RunStreamEnvelope
): CompactRunStreamTransition {
  const stateResult = compactRunStreamStateSchema.safeParse(inputState);
  const envelopeResult = runStreamEnvelopeSchema.safeParse(inputEnvelope);
  if (!stateResult.success || !envelopeResult.success)
    return failed('Envelope state shape is invalid');
  const state = stateResult.data;
  const envelope = envelopeResult.data;
  if (state.runId !== '' && envelope.runId !== state.runId)
    return failed('Envelope run ID changed');
  if (state.lastSequence !== null && envelope.sequence <= state.lastSequence) {
    return { success: true, disposition: 'ignored_duplicate', state };
  }
  if (state.runTerminal) return failed('Envelope appears after durable terminal');
  const expectedSequence = state.lastSequence === null ? 0 : state.lastSequence + 1;
  if (!Number.isSafeInteger(expectedSequence) || envelope.sequence !== expectedSequence) {
    return failed('Envelope sequence has a forward gap');
  }
  if (envelope.op === 'reset') {
    if (state.lastSequence === null) return failed('Reset requires an earlier persisted envelope');
    const expectedGeneration = state.generation + 1;
    if (!Number.isSafeInteger(expectedGeneration) || envelope.generation !== expectedGeneration) {
      return failed('Reset did not increment generation exactly once');
    }
    return {
      success: true,
      disposition: 'applied',
      state: compactRunStreamStateSchema.parse({
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        generation: envelope.generation,
        status: 'running',
        runTerminal: false,
        ui: initialUIMessageLifecycleState(),
      }),
    };
  }
  if (envelope.generation !== state.generation) return failed('Generation changed without reset');
  if (envelope.op === 'append') {
    const ui = transitionUIMessageLifecycle(state.ui, envelope.chunk);
    if (!ui.success) return failed(`AI message chunk lifecycle is invalid: ${ui.reason}`);
    return {
      success: true,
      disposition: 'applied',
      state: compactRunStreamStateSchema.parse({
        ...state,
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        status:
          state.status === 'queued' ||
          (state.status === 'waiting_for_approval' &&
            envelope.chunk.type === 'tool-approval-response')
            ? 'running'
            : state.status,
        ui: ui.state,
      }),
    };
  }
  if (envelope.op === 'status') {
    if (envelope.status === 'waiting_for_approval' && !hasPendingToolApproval(state.ui)) {
      return failed('Approval status requires a typed outstanding approval request');
    }
    return {
      success: true,
      disposition: 'applied',
      state: compactRunStreamStateSchema.parse({
        ...state,
        runId: envelope.runId,
        lastSequence: envelope.sequence,
        status: envelope.status,
      }),
    };
  }
  if (!state.ui.terminal) {
    return failed('Durable terminal arrived before the AI message lifecycle completed');
  }
  return {
    success: true,
    disposition: 'applied',
    state: compactRunStreamStateSchema.parse({
      ...state,
      runId: envelope.runId,
      lastSequence: envelope.sequence,
      status: envelope.status,
      runTerminal: true,
    }),
  };
}

export function reduceCompactRunStream(
  envelopes: readonly RunStreamEnvelope[]
): CompactRunStreamState {
  let state = initialCompactRunStreamState();
  for (const envelope of envelopes) {
    const transition = transitionCompactRunStreamState(state, envelope);
    if (!transition.success || transition.disposition !== 'applied') {
      throw new TypeError(transition.success ? 'Duplicate migration envelope' : transition.reason);
    }
    state = transition.state;
  }
  return state;
}
