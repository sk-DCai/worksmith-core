// The permission key a deliberate user notification is judged under, and the
// bounds that keep it a ping rather than a channel.
//
// WHY ITS OWN KEY — the `a2a.message` argument, turned inward. A notification
// names neither a path, a program, a connected app, a page, nor a peer agent:
// its one recipient is the user of THIS machine, and its one effect is a local
// OS banner. Judging it under any borrowed key would let a rule written about
// some other surface silently govern whether an agent may tap the user on the
// shoulder — or the reverse.
//
// WHY IT IS ALLOW BY DEFAULT — the same reasoning that made `a2a.message` the
// first non-filesystem allow, one step stronger. A message to a peer at least
// starts another run; a notification starts nothing, spends nothing, and leaves
// the machine not at all — the banner is composed by MAIN from a length-capped
// body, and clicking it merely focuses the app on the originating task. The
// whole point of the tool is that a watcher which found something CAN say so
// while the user is elsewhere; a card in front of "tell the user" would defeat
// exactly that. Like `a2a.message`, allow-by-default is a DEFAULT the user can
// move: the key compiles into the ruleset (compile-ruleset.ts), so a `deny` or
// `ask` rule aimed at it takes effect like any other.
//
// WHAT KEEPS IT FROM BECOMING SPAM is tool-side, not gate-side: the body is
// capped at {@link USER_NOTIFICATION_LIMITS.bodyCharacters} and a run may send
// at most {@link USER_NOTIFICATION_LIMITS.callsPerRun} — see notify-tools.ts.

/** The permission key a deliberate user notification is judged under. */
export type NotifyPermissionKey = 'notify.user';

/** The one key in {@link NotifyPermissionKey}, as a value. */
export const NOTIFY_USER_PERMISSION_KEY: NotifyPermissionKey = 'notify.user';

/** The tool id the model calls and every registration site keys on. */
export const NOTIFY_USER_TOOL_NAME = 'notify_user';

/**
 * The permission target every call carries: there is exactly one recipient, so
 * there is exactly one target. Structural (`notify:`), for the reason `agent:`
 * and `media:` are: a folder-grant pattern is an absolute path, so no such
 * pattern can ever match a target that does not start with `/`.
 */
export const NOTIFY_USER_TARGET = 'notify:user';

/**
 * The bounds that make a ping a ping.
 *
 * `bodyCharacters` is the banner's whole budget — an OS notification truncates
 * around two lines, so anything longer is prose pretending to be a ping.
 * `inputCharacters` bounds the RAW input so normalization (newline collapse,
 * trim) has something to run on before the 240 is enforced with honest copy
 * rather than a schema error. `callsPerRun` is the anti-spam bound: a watcher
 * that changed three things has said everything a banner can say.
 */
export const USER_NOTIFICATION_LIMITS = {
  bodyCharacters: 240,
  inputCharacters: 1_000,
  callsPerRun: 3,
} as const;
