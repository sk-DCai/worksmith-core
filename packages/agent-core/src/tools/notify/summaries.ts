// The approval card for a deliberate user notification.
//
// Rendered rarely by design: `notify.user` compiles to `allow` by default (see
// permission-keys.ts), so this copy appears only where a user or a rule has
// deliberately turned pings into a question. It still has to be good, for the
// reason the a2a card states: a gated tool with no summary falls back to the
// runtime's generic question, which says less than nothing on the one screen
// where a person is deciding.
//
// UNLIKE the a2a card, this one DOES echo the body — the media card's trade,
// not the a2a card's, and the difference is the recipient. The a2a body is
// aimed at another agent, so echoing it hands a prompt a stage on a consent
// surface. THIS body's entire purpose is to be read by the person holding the
// card: approving shows them exactly this text as a banner, so hiding it here
// would ask for consent to a message the card refuses to show. It is bounded
// (240 chars tool-side, excerpted further here) exactly like the media prompt.

import { echoToolArgument } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { NOTIFY_USER_PERMISSION_KEY, NOTIFY_USER_TARGET } from './permission-keys.js';

/** What the card shows of the body — the media card's prompt budget. */
const MAX_ECHOED_BODY_CHARS = 140;

/** The `notify_user` input the card needs, read defensively. */
export interface UserNotificationSummaryInput {
  readonly body?: unknown;
}

/**
 * The card copy for one ping.
 *
 * `low`, argued rather than defaulted: nothing leaves the machine, no run is
 * started, no quota is spent, and no file is touched — strictly less authority
 * than `a2a.message`'s `medium` (which starts a run) and on the same rung as
 * `capability.search` (which reaches nothing and changes nothing). What a ping
 * spends is the user's attention, and the tool-side per-run cap bounds that.
 */
export function summarizeUserNotification(input: unknown): ToolSummary {
  const source = coerceUserNotificationInput(input);
  const body = echoToolArgument(source.body, MAX_ECHOED_BODY_CHARS);
  return {
    question: 'Let this agent show you a system notification?',
    redactedArgs: body === null ? {} : { body },
    riskProfile: 'low',
    target: NOTIFY_USER_TARGET,
  };
}

/** Best-effort input extraction for the card; never throws on odd input. */
export function coerceUserNotificationInput(input: unknown): UserNotificationSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  return { body: (input as Record<string, unknown>).body };
}

export { NOTIFY_USER_PERMISSION_KEY };
