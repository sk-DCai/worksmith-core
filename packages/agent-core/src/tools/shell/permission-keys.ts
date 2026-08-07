// The permission key `shell.run` is judged under.
//
// `fs.list` and `fs.search` deliberately reused `fs.read`'s key: they cross the
// same `resolveWithinGrant` boundary and disclose strictly less than a read
// already may, so they reach no path a read cannot open, and a private key
// would have put an approval card in front of every folder an agent tries to
// explore with no grant category to silence it.
//
// None of that reasoning survives contact with a command. A folder grant is a
// statement about PATHS; a running program is not reached through a path check,
// and nothing about `<grant>/**` describes what it may do once it is running.
// Running a program therefore gets a key of its own, matched by no folder-grant
// rule, no posture short of the user's own blanket consent, and no settings
// tier below full access — so the compiled ruleset's answer is `ask` unless the
// user has said otherwise in as many words.

/** The permission key a command execution is judged under. */
export type ShellPermissionKey = 'shell.run';

/** The one key in {@link ShellPermissionKey}, as a value. */
export const SHELL_RUN_PERMISSION_KEY: ShellPermissionKey = 'shell.run';

/** The tool id the model calls and every registration site keys on. */
export const SHELL_RUN_TOOL_NAME = 'shell.run';
