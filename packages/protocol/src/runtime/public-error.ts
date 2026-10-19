import { z } from 'zod';
import { RUNTIME_LIMITS, withSerializedByteCap } from './limits.js';
import { retryRefusalReasonSchema } from './retry-eligibility.js';
import { RUN_STEP_LIMIT } from './step-limits.js';

export const publicErrorCodeSchema = z.enum([
  'validation_error',
  'payload_too_large',
  'not_found',
  'conflict',
  'skill_capacity_reached',
  'skill_folder_invalid',
  'skill_name_taken',
  'credential_unavailable',
  'managed_account_required',
  'permission_denied',
  'agent_paused',
  'workspace_suspended',
  'spend_ceiling_reached',
  'credit_exhausted',
  'model_unpriced',
  'progress_stalled',
  'step_limit_reached',
  'tools_changed',
  'runtime_unavailable',
  'model_unreachable',
  'model_dispatch_failed',
  'model_connection_unavailable',
  'model_source_refused',
  'model_request_rejected',
  'model_unavailable',
  'model_rate_limited',
  'stream_gap',
  'outcome_unknown',
  'effect_unresolved',
  'not_interrupted',
  'cancelled',
  'content_filtered',
  'sensitive_content',
  'internal_boundary_error',
]);
export type PublicErrorCode = z.infer<typeof publicErrorCodeSchema>;

export const publicErrorActionSchema = z.enum([
  'retry',
  'reconnect',
  'unlock_credentials',
  'resolve_outcome',
  'confirm_sensitive',
]);
export type PublicErrorAction = z.infer<typeof publicErrorActionSchema>;

type PublicErrorDefinition = {
  readonly message: string;
  readonly retryable: boolean;
  readonly action?: PublicErrorAction;
};

export const PUBLIC_ERROR_DEFINITIONS = {
  managed_account_required: {
    message: 'Sign in to your Worksmith account to use managed models.',
    retryable: false,
  },
  validation_error: { message: 'The request was invalid.', retryable: false },
  payload_too_large: { message: 'The request was too large.', retryable: false },
  not_found: { message: 'The requested item was not found.', retryable: false },
  conflict: {
    message: 'The request conflicted with current state.',
    retryable: true,
    action: 'retry',
  },
  skill_capacity_reached: {
    message: "There's no room for another skill. Remove one first.",
    retryable: false,
  },
  /**
   * L4-2: the folder the person picked is not a skill Worksmith can add (no
   * SKILL.md, bad frontmatter, a symlink, too large). The copy says what a skill
   * folder needs, because the person can fix the folder and pick it again.
   */
  skill_folder_invalid: {
    message:
      "This folder isn't a skill Worksmith can add. A skill folder has a SKILL.md file with a name and a description.",
    retryable: false,
  },
  /** L4-2: the name belongs to a first-party skill or one already added. */
  skill_name_taken: {
    message: 'A skill with this name already exists.',
    retryable: false,
  },
  credential_unavailable: {
    message: 'The selected connection is unavailable.',
    retryable: false,
    action: 'unlock_credentials',
  },
  permission_denied: { message: 'Permission was not granted.', retryable: false },
  /**
   * The selected agent is paused, so admission refused before any provider work.
   *
   * Its own code because `permission_denied` — which this used to collapse into
   * — answers a completely different question. A user who paused an agent and
   * then messaged it was told "Permission was not granted.", with no mention of
   * pausing and no way back: the chat's empty state had promised "Your first
   * message starts a run on this agent" and the composer was fully enabled
   * (drive 2026-08-15, D-35). Nothing was withheld from the user here; the
   * agent is simply switched off, and saying so is the whole remedy.
   */
  agent_paused: {
    message: 'This agent is paused, so nothing runs until you resume it.',
    retryable: false,
  },
  /**
   * W0b: the WORKSPACE is stopped — a manual e-stop, a tripped spend cap, or
   * both at once — so admission started nothing new.
   *
   * Its own code for the reason `agent_paused` got one (D-35): the nearest
   * existing answers are all about something else. `permission_denied` says
   * nothing was granted, `runtime_unavailable` says the product is broken, and
   * `agent_paused` names the wrong subject entirely — a user who stopped the
   * workspace and then watched a run refuse with "This agent is paused" would go
   * looking at the agent. Not retryable: the remedy is a decision in Settings,
   * and offering Retry would invite hammering a door that is deliberately shut.
   */
  workspace_suspended: {
    message: 'Work is stopped for this workspace until you resume it.',
    retryable: false,
  },
  /**
   * W0b: the rolling spend window reached its ceiling. Distinct from
   * `workspace_suspended` because the remedy is different and time-bound — the
   * window rolls, or the user raises the limit — and because a person reading
   * "stopped until you resume it" for a budget they set would look for a switch
   * that is not the one they need.
   */
  credit_exhausted: { message: 'You’re out of Worksmith credit.', retryable: false },
  spend_ceiling_reached: {
    message: 'This workspace reached its spending limit for now.',
    retryable: false,
  },
  /**
   * W0b checkpoint (b): the attempt-boundary ledger could not price this model,
   * so it refused the dispatch rather than reserving a guess (§10.2's
   * fail-closed missing-price rule).
   *
   * Its own code because none of the neighbours is true. `spend_ceiling_reached`
   * would send the user to raise a limit that is not what stopped them,
   * `validation_error` blames a request that was perfectly well formed, and
   * `internal_boundary_error` — which is what this refusal surfaced as before it
   * had a code — says the product broke when in fact a deliberate control fired.
   * Not retryable: the same model at the same price is refused identically, and
   * the way through is a setting (a per-source maximum) or a different model.
   */
  model_unpriced: {
    message: 'This model has no price set, so it cannot run under a spending limit.',
    retryable: false,
  },
  /**
   * W0b: one of the turn guards stopped a runaway turn — the model returned
   * empty replies over and over, or repeated itself until it was clear it was
   * not going anywhere.
   *
   * NOT RETRYABLE, and that is the whole reason it has its own code. These runs
   * published as `internal_boundary_error`, which is retryable and offers "Try
   * again" — on a failure that is DETERMINISTIC. The same history and the same
   * prompt produce the same loop, so the offer burns another run and another
   * bill to arrive at the same place. Nothing broke, either: the guard is a
   * control that fired, and "A safe response could not be read." describes a
   * defect instead.
   *
   * No `action`: the way out is to change the request, and there is no canned
   * gesture for that this envelope can name honestly.
   */
  progress_stalled: {
    message: 'The agent stopped making progress, so this run was ended.',
    retryable: false,
  },
  /**
   * RT-3 (D1): the run used its whole step allowance without finishing. A job
   * parks resumable instead and never shows this; a run with no job to park
   * ends here. Not the product breaking, and not retryable: the same request
   * would spend the same allowance again. The number is RUN_STEP_LIMIT's, so the
   * sentence follows the allowance (STEP-CAP-1, CL-1488).
   */
  step_limit_reached: {
    message: `Stopped after ${RUN_STEP_LIMIT} steps without finishing.`,
    retryable: false,
  },
  /**
   * RESUME-TOOLS-1: Continue after a restart found a step still open (a call
   * with no result, or an approved call waiting to run) and the app's tools had
   * changed since it was written, so replaying it could run a definition it
   * was never checked with. Not retryable: the same checkpoint meets the same
   * tools again. Starting the task again is what works.
   */
  tools_changed: {
    message:
      "This task stopped because the agent's tools changed partway through a step. Start it again to carry on.",
    retryable: false,
  },
  runtime_unavailable: {
    message: 'The agent runtime is unavailable.',
    retryable: true,
    action: 'retry',
  },
  /**
   * L1-7b: the connection to the model kept failing (a dropped network, or the
   * provider answering 5xx or 429) until the run's retry budget ran out. Not the
   * product breaking, and worth another try once the connection is back.
   */
  model_unreachable: {
    message: "Couldn't reach the model. Check your connection and try again.",
    retryable: true,
    action: 'retry',
  },
  model_dispatch_failed: {
    message: 'Worksmith could not prepare the selected model. No model request was sent.',
    retryable: true,
    action: 'retry',
  },
  model_connection_unavailable: {
    message:
      'The selected model connection could not authorize this request. Check it in Settings → Providers.',
    retryable: false,
    action: 'unlock_credentials',
  },
  model_source_refused: {
    message:
      'The selected model connection cannot be used for this work. Choose another connection.',
    retryable: false,
  },
  model_request_rejected: {
    message:
      'The model service rejected this request before generating a reply. Try another model.',
    retryable: false,
  },
  model_unavailable: {
    message: 'The selected model is unavailable. Choose another model.',
    retryable: false,
  },
  model_rate_limited: {
    message: 'The model connection has reached its usage limit. Try again later.',
    retryable: true,
    action: 'retry',
  },
  stream_gap: {
    message: 'The live update stream needs to reconnect.',
    retryable: true,
    action: 'reconnect',
  },
  outcome_unknown: {
    message: 'The result could not be confirmed.',
    retryable: false,
    action: 'resolve_outcome',
  },
  /**
   * L1-8b: Continue was refused because the person has not yet said whether
   * each action the task was unsure about happened. Not retryable: the remedy
   * is to answer those, not to press Continue again.
   */
  effect_unresolved: {
    message: 'Say whether each action happened before continuing this task.',
    retryable: false,
  },
  /**
   * L1-8b: Continue or an effect answer arrived for a task that is not
   * interrupted (it already continued, or it ended). Nothing to do.
   */
  not_interrupted: {
    message: 'This task is not interrupted.',
    retryable: false,
  },
  cancelled: { message: 'The run was stopped.', retryable: false },
  /**
   * The provider's own safety filter suppressed the generation. Distinct from
   * `internal_boundary_error` because the two demand different things of the
   * reader: a boundary error is ours to fix and worth retrying verbatim, while
   * a filtered reply will be filtered again unless the request changes. Live
   * (F-22), a filtered turn was recorded as a COMPLETED run with a blank answer
   * and thumbs up/down — the product asserting an empty reply was the agent's
   * work. This code is what lets every surface say otherwise. It stays
   * retryable: the decision is the user's, and Retry is an affordance
   * (INTENT §11), not a promise that the same words will pass.
   */
  content_filtered: {
    message: 'The safety filter blocked this reply.',
    retryable: true,
    action: 'retry',
  },
  /**
   * M13b (D-06): the run was refused at admission because the message looks
   * like it carries a credential. Distinct from `validation_error` because the
   * request was well-formed and from `permission_denied` because nothing was
   * withheld — the user is being told something, and there IS a way through.
   *
   * The envelope is codes-only by construction (`publicErrorSchema` rejects any
   * non-canonical message), which is exactly the discipline this failure needs:
   * the refusal can say a credential shape was seen without republishing it.
   * WHICH patterns fired stays trusted-side; the matched text is never captured
   * anywhere, by anyone (see `containsSensitiveData`).
   *
   * Retryable, because a re-send CAN succeed — with the message edited, or with
   * `acknowledgeSensitiveContent` set. `confirm_sensitive` rather than `retry`
   * so no surface offers a bare "Try again" that would repeat verbatim and fail
   * identically (the F-57 mistake), and so the copy can state the real cost of
   * proceeding.
   */
  sensitive_content: {
    message: 'This message looks like it contains a credential.',
    retryable: true,
    action: 'confirm_sensitive',
  },
  internal_boundary_error: {
    message: 'A safe response could not be read.',
    retryable: true,
    action: 'retry',
  },
} as const satisfies Record<PublicErrorCode, PublicErrorDefinition>;

const publicErrorObjectSchema = z
  .object({
    code: publicErrorCodeSchema,
    message: z.string().min(1).max(RUNTIME_LIMITS.errorTextBytes),
    retryable: z.boolean(),
    action: publicErrorActionSchema.optional(),
    details: z.object({ reason: retryRefusalReasonSchema }).strict().optional(),
  })
  .strict();

/**
 * Sentences a code used to carry, which persisted records (a run's terminal
 * stream envelope) may still hold. Read, never written: createPublicError
 * always writes today's. STEP-CAP-1: the step allowance was 120 before CL-1460.
 */
const RETIRED_MESSAGES: Partial<Record<PublicErrorCode, readonly string[]>> = {
  step_limit_reached: ['Stopped after 120 steps without finishing.'],
};

/** Only canonical, non-reflective public messages are allowed across a boundary. */
export const publicErrorSchema = publicErrorObjectSchema.superRefine((value, context) => {
  const definition = PUBLIC_ERROR_DEFINITIONS[value.code];
  if (
    (value.message !== definition.message &&
      !(RETIRED_MESSAGES[value.code]?.includes(value.message) ?? false)) ||
    value.retryable !== definition.retryable ||
    value.action !== ('action' in definition ? definition.action : undefined)
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Public errors must use the canonical safe definition',
    });
  }
});
export type PublicError = z.infer<typeof publicErrorSchema>;

export function createPublicError(code: PublicErrorCode): PublicError {
  return publicErrorSchema.parse({ code, ...PUBLIC_ERROR_DEFINITIONS[code] });
}

/** Maps an arbitrary internal failure without inspecting or reflecting it. */
export function mapToPublicError(code: PublicErrorCode, _cause: unknown): PublicError {
  return createPublicError(code);
}

export function publicResponseSchema<ValueSchema extends z.ZodTypeAny>(value: ValueSchema) {
  return withSerializedByteCap(
    z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), value }).strict(),
      z.object({ ok: z.literal(false), error: publicErrorSchema }).strict(),
    ]),
    RUNTIME_LIMITS.responseBytes,
    'Response'
  );
}
