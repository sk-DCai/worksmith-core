// The narrow boundary `notify_user` depends on. agent-core stays free of the
// process transport for the same reason it stays SQLite-free: this file is
// TYPES ONLY, and a composition injects the concrete delivery — in production,
// a durable chat post for a routine's own run, plus a one-way utility→main
// frame that main composes into a native OS banner.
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
  /**
   * The tool call this ping IS, from the runtime — the natural key a durable
   * post needs. A resumed call re-executes under the same id, so the chat row
   * it writes collapses onto the one already there instead of doubling.
   */
  readonly toolCallId: string;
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
 * What the delivery boundary ASKED FOR, spelled so the tool cannot overclaim.
 *
 * The old shape was a bare `delivered: true`, and the note the model read off
 * it said "the user is notified with exactly this text". Neither was true: main
 * dropped the banner whenever the window was focused, so a routine's ping went
 * nowhere and the model still reported it sent. This shape separates the two
 * facts the boundary actually has.
 *
 * `chat` is knowledge: the boundary wrote the row itself, or it did not.
 * `banner` is a REQUEST, never an observation — the frame is one-way, and main
 * applies the preference, the focus rule and the on-screen rule after this
 * returns. Nothing here may ever claim a banner was seen.
 */
export type UserNotificationBannerRequest =
  /** The frame reached the transport. Whether it becomes a banner is main's call. */
  | 'requested'
  /** No frame was posted — the transport refused it, so only the chat row exists. */
  | 'not_attempted';

export type UserNotificationOutcome =
  | {
      readonly posted: true;
      /** True when the body also landed in the run's conversation as a routine post. */
      readonly chat: boolean;
      readonly banner: UserNotificationBannerRequest;
    }
  | { readonly posted: false; readonly refusal: UserNotificationRefusal };

/** The delivery boundary injected into `notify_user`. Synchronous: a one-way frame post. */
export interface UserNotificationPort {
  deliver(request: UserNotificationRequest): UserNotificationOutcome;
}
