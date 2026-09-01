// The permission key `ask_user` is judged under, and its fixed target.
//
// WHY ITS OWN KEY. The same argument every non-filesystem tool has made once:
// a folder grant is consent about PATHS, and putting a question card in the
// user's own thread names no path, no program, no outside service and no other
// agent. There is nothing for `<grant>/**` to be about, so the key is matched
// by no folder-grant rule and is its own class in the compiler.
//
// WHY IT IS ALLOW BY DEFAULT (stated in the compiler's defaults layer). The
// gated keys that ask all buy authority: a command can do anything the user
// can, an app call reaches a third party, a fetch tells a stranger the user is
// looking, a generation spends quota. This tool buys NONE — it renders a card
// in the user's own transcript and ends the turn; the answer only arrives if
// the user chooses to send one, and everything the agent then does with it is
// gated exactly as before. Putting an approval card in front of "may I ask you
// a question?" would itself be the question, asked worse.
//
// WHAT ALLOW-BY-DEFAULT IS NOT. It is not ungated. The tool carries gate
// metadata and is built into the same classification set as every other tool,
// so the key appears in the compiled ruleset and a `deny` or `ask` rule aimed
// at it takes effect like any other. Allow-by-default is a DEFAULT the user can
// move; absent-from-the-set is a hole they cannot.

/**
 * The tool id the model calls, re-exported from the protocol rather than
 * spelled again: the transcript's promotion seam matches this tool's OUTPUT
 * part by the UI part type the AI SDK derives from this exact name, so the two
 * spellings must be one.
 */
export { ASK_USER_TOOL_NAME } from '@worksmith/protocol';

/** The permission key an ask-the-user card is judged under. */
export type AskUserPermissionKey = 'user.ask';

/** The one key in {@link AskUserPermissionKey}, as a value. */
export const ASK_USER_PERMISSION_KEY: AskUserPermissionKey = 'user.ask';

/**
 * The single permission target every call reports.
 *
 * Structural, for the reason `capability:` and `agent:` are: a folder-grant
 * pattern is an absolute path ending in `/**`, and no such pattern can match a
 * string that does not start with `/`. Fixed rather than derived from input
 * because every call targets the same thing — the user's attention — and a
 * target minted from the model-written prompt would be a consent string the
 * model authors.
 */
export const ASK_USER_TARGET = 'user:question';
