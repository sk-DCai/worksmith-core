// The one sentence that tells the MODEL which folders it may work in, and the
// fixed `fs.write` description that points at it.
//
// WHY THIS EXISTS (F-GRANT-1, live drive 2026-09-01). A user granted a folder
// through the rendered Settings form and then asked for a file by name with no
// path — "write a two-line haiku about deadlines into haiku.md". Nothing in the
// turn had ever named the granted folder: not the system prompt (it carries
// rules, persona, memory and skills, and no workspace section), not the tool
// schemas, not the tool descriptions. So the model invented the container paths
// it knows from elsewhere — `/workspace/haiku.md`, then `/mnt/data/haiku.md`,
// then `/home/oai/share/haiku.md` — every one of them outside every grant, and
// `resolveWithinGrant` refused each with `out_of_grant`. No approval card can
// appear on that path BY DESIGN (asking a user to approve a write the tools
// would refuse whatever the answer is, is the F-12 defect), so the user saw a
// folder they had just granted and an agent insisting it had none. The grant
// reached the gate exactly as intended; the agent was never told the path.
//
// ADVISORY, NOT ENFORCEMENT. This is description copy. The boundary is still
// `resolveWithinGrant` against the LIVE grants at call time (F-13), so a folder
// revoked mid-run stops the very next call even though the sentence the model
// read at the start of the turn still names it. Nothing here can widen a run.
//
// SAID ONCE, IN THE TURN'S VOLATILE BLOCK (L2-3). The list used to ride the
// `fs.write` description, which put live data inside the tool definitions and
// broke the provider's cached prompt prefix every time a folder was granted. It
// now reaches the model through `fs.write`'s gate metadata (`turnContext`), read
// once per turn into the context appended to the newest user message; the
// description itself is a constant that says where to look.
//
// OFFERED MEANS OPENABLE (OUTPUTS-GRANT-1). The caller passes only the grants
// the file tools' own `resolveWithinGrant` accepts at that moment AND whose
// folder the port's `listDirectory` opens (`fs-tools.ts`), so no folder is
// named here that `fs.list` would then refuse: a missing, moved or
// not-yet-made folder is left out.

import type { FolderGrant } from '@worksmith/protocol';
import { friendlyPath } from './summaries.js';

/**
 * How many folders the sentence names before it summarizes the rest. A person
 * granting a dozen folders still gets a usable list; the tail is counted rather
 * than printed so one unusual agent cannot crowd out the tool's own copy.
 */
export const MAX_LISTED_GRANTED_FOLDERS = 8;

/**
 * Characters the folder list may spend, and the reason it is bounded by SIZE and
 * not only by count: this sentence rides a tool DESCRIPTION across the provider
 * boundary, and OpenAI caps a function description at 1 024 characters. A grant
 * path may be 4 096 (`MAX_PATH_LENGTH`), so eight of them is a request the
 * provider rejects outright — the whole toolset gone, for a sentence meant to
 * help. The budget leaves ample room for the tool's own copy above it.
 *
 * The FIRST folder is always named even when it alone exceeds the budget: a
 * sentence that is slightly long is a risk, and a sentence that names no folder
 * at all is the defect this module exists to fix.
 */
const GRANTED_FOLDER_LIST_BUDGET = 600;

/**
 * The folders this agent may reach, written for the model.
 *
 * Each folder is named with what it admits, because "read only" and "read and
 * write" are the difference between a path a write can land in and one it
 * cannot — a list that hid the distinction would trade one wrong guess for
 * another. Paths are shortened against `homeDir` the same way the approval card
 * and the Access screen shorten them, so the folder the user granted reads back
 * to them in the form the product taught — and `~/…` is a form the tools accept,
 * because `expandHomePath` resolves it before the grant check.
 */
export function grantedFoldersNote(all: readonly FolderGrant[], homeDir?: string): string {
  // A folder the person turned off (no read, no write) is not one the agent may use.
  const grants = all.filter((grant) => grant.read || grant.write);
  if (grants.length === 0) {
    return 'No folder is granted to this agent yet, so every path is refused until someone grants one.';
  }
  const named: string[] = [];
  let spent = 0;
  for (const grant of grants.slice(0, MAX_LISTED_GRANTED_FOLDERS)) {
    const access = grant.write ? 'read and write' : 'read only';
    let entry = `${friendlyPath(grant.path, homeDir)} (${access})`;
    // Even the always-named first folder must respect the budget: one 4096-char
    // path would push the description past the vendor's 1024 cap and a vendor
    // 400 there kills the WHOLE toolset. A middle-elided path stays a usable
    // hint (the model asks, or the user recognises it) — a dead toolset is not.
    if (named.length === 0 && entry.length > GRANTED_FOLDER_LIST_BUDGET) {
      const head = grant.path.slice(0, 120);
      const tail = grant.path.slice(-120);
      entry = `${head}…${tail} (${access})`;
    }
    if (named.length > 0 && spent + entry.length > GRANTED_FOLDER_LIST_BUDGET) break;
    named.push(entry);
    spent += entry.length + ', '.length;
  }
  const remaining = grants.length - named.length;
  const tail = remaining > 0 ? `, and ${remaining} more` : '';
  return `Folders this agent may use, and the only paths any file tool can reach: ${named.join(', ')}${tail}. When a file is asked for without a folder, put it inside one of these — every other path is refused.`;
}

/**
 * `fs.write`'s description: fixed text, so granting a folder never changes the
 * tool definitions the provider caches. The folders themselves are named by
 * {@link grantedFoldersNote} in the turn's Worksmith context.
 */
export const FS_WRITE_DESCRIPTION =
  'Save a new file (or overwrite an existing one) inside a granted folder. Provide an absolute path and the full file contents. The folders this agent may use are listed in the Worksmith context for this turn; every other path is refused.';
