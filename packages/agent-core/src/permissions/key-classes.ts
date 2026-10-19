// Permission key CLASSES the compiler broadens or refuses as a group, each with
// the reason it is its own class. Moved out of compile-ruleset.ts unchanged (the
// line ceiling), so the compiler keeps the rules and this file keeps the "why".
// Pure constants: no imports, and nothing here decides anything on its own.

/**
 * Running a program. Its own class, listed separately from every filesystem key
 * because the surfaces that broaden filesystem permission were all written
 * about FILES and must not silently pick this up.
 *
 * A folder grant is the case that matters. It says "the agent may put files
 * here", and the `approve-in-granted` posture turns that into a write allow
 * scoped to `<grant>/**`. Nothing equivalent is true of a command: a grant is a
 * statement about paths, and a running process is not reached through a path
 * check — `curl`, a write to `/etc` and a `cd /` are not paths the pattern can
 * refuse. So no folder grant and no posture short of `full-access` admits one,
 * and the compiled answer stays `ask`.
 *
 * `full-access` DOES admit it, and that is a deliberate reading of the product's
 * own words: the setting says "works without asking", not "writes files without
 * asking". A tier that excluded commands would put a card in front of every
 * command for a user who has explicitly asked for none, which teaches people to
 * click through cards — the failure mode the whole approval system exists to
 * avoid. The hardline blocklist still applies.
 */
export const EXECUTION_KEYS = ['shell.run'] as const;

/**
 * Reaching a connected app. A THIRD class, listed apart from both the
 * filesystem keys and the execution key, because the surfaces that broaden
 * either of those were written about files and processes on THIS computer.
 *
 * The folder-grant argument that excluded `shell.run` applies here with nothing
 * left over, and one step more forcefully: a command at least has a working
 * directory the grant can bound, and a capability has no path at all. There is
 * no sense in which `approve-in-granted` could describe it, so no grant and no
 * posture short of `full-access` admits one and the compiled answer stays
 * `ask`.
 *
 * `full-access` DOES admit it, on the same reading as a command: the setting
 * says "works without asking", and a tier that excluded connected apps would
 * put a card in front of every one for a user who has explicitly asked for
 * none — which teaches people to click through cards, the failure mode the
 * whole approval system exists to avoid.
 *
 * NOT in {@link compileHardlineBlocklist}. That list is absolute PATHS, and a
 * capability target (`capability:<app>/<capability>`) can never match one, so
 * adding these keys would compile rules that read as protection and match
 * nothing. What a connected app must never be allowed to do is a real question
 * and it belongs to catalog ADMISSION — a capability that is not offered cannot
 * be executed by any posture — not to a path-shaped blocklist.
 */
export const CAPABILITY_EXECUTION_KEYS = ['capability.execute'] as const;

/**
 * Reaching the network. Its own class again, and for a stronger version of the
 * same argument: a command at least STARTS somewhere a folder grant named, so
 * the grant contributes one real bound. A fetch has no path at all — there is
 * nothing for `<grant>/**` to be about, and no posture written about files has
 * any opinion on whether the agent may tell a third party the user is looking.
 *
 * `full-access` admits it, reading the product's own words the same way the
 * execution keys do: the setting says "works without asking". A tier that
 * excluded fetches would put a card in front of every page for a user who has
 * explicitly asked for none.
 *
 * Kept OUT of {@link compileHardlineBlocklist} deliberately. The hardline is a
 * list of absolute filesystem patterns; adding this key to it would compile
 * rules like `deny web.fetch /app-data/**`, which match no origin and would
 * read to the next person as protection that does not exist.
 */
export const NETWORK_KEYS = ['web.fetch'] as const;

/** Generation spends quota the way an app call does; full-access broadens it the same way. */
export const MEDIA_GENERATION_KEYS = ['media.image', 'media.generate', 'media.music'] as const;

/**
 * Running agent code (L3-1). Available ONLY under Full access: the default is a
 * stated DENY, not an ask, because a script is not a single command a person can
 * read on a card — it is a program with subprocesses — and the product's copy
 * for Full access ("works without asking") is the only consent that covers it.
 * Both Full-access surfaces broaden it. Kept out of the path-shaped hardline
 * blocklist: the target is a capability, and a path rule would match nothing.
 * Separately, the tools are offered only while C3's RUNNER_ENABLED is on and the
 * profile's kill switch is off (L3-5).
 */
export const CODE_KEYS = ['code.run', 'code.publish'] as const;

/**
 * An agent's own routines, changed under Full access (L3-4, the v1.1 matrix).
 * Creating, editing and pausing or resuming one is the agent doing the work it
 * was asked to do, so Full access (and only Full access) stops asking. Deleting
 * a routine still asks: "Deleting and sending still ask" is the posture's own
 * sentence. Listing allows everywhere, as a read.
 */
export const SCHEDULE_CHANGE_KEYS = [
  'schedule.create',
  'schedule.update',
  'schedule.set_enabled',
] as const;
