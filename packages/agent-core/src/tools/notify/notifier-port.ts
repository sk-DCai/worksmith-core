// The narrow boundary `notify_user` depends on. agent-core stays free of the
// process transport for the same reason it stays SQLite-free: this file is
// TYPES ONLY, and a composition injects the concrete delivery — in production,
// a one-way utility→main frame that main composes into a native OS banner.
//
// The split carries the same safety property the a2a port states. The PORT
// resolves the run's product identity and posts the frame; it makes no decision
// about whether the agent was allowed to ping — that is the gate's, upstream of
// here. The TOOL owns the model-facing shape, the length normalization, the
// per-run cap and the refusal vocabulary, and hands the port an
// already-bounded body. Neither half can widen the other: the port cannot
// invent a sender, and the tool cannot exceed the frame's own byte cap.

/** A fully-validated ping. `body` is already normalized and length-capped. */
export interface UserNotificationRequest {
  /** The trusted RUNTIME run id, from gate state — never anything the model wrote. */
  readonly runId: string;
  /** The run's trusted agent identity, bound at tool-build time. */
  readonly agentId: string;
  readonly body: string;
}

/**
 * Why a ping did not happen. One member, deliberately: everything the MODEL can
 * fix (empty body, over-length body, the per-run cap) is refused by the tool
 * before the port is reached, so the only thing left for the port to report is
 * that the machinery under it could not deliver — the run's identity did not
 * resolve, or the transport is gone. Retrying cannot help with either.
 */
export type UserNotificationRefusal = 'delivery_failed';

/**
 * What the delivery boundary did. `delivered: true` means the frame is handed
 * to the transport — not that a banner is on screen: main still applies its own
 * focus suppression (a user already looking at the app needs no banner), which
 * is main's call and invisible from here by design.
 */
export type UserNotificationOutcome =
  | { readonly delivered: true }
  | { readonly delivered: false; readonly refusal: UserNotificationRefusal };

/** The delivery boundary injected into `notify_user`. Synchronous: a one-way frame post. */
export interface UserNotificationPort {
  deliver(request: UserNotificationRequest): UserNotificationOutcome;
}
