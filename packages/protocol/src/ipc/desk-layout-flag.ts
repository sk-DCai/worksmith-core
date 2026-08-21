/**
 * The desk layout rollback switch (agent-desktop plan §7 W2 — "Rollback: the
 * four-column layout stays behind a flag for one release").
 *
 * W2 replaces the desk's four-column row (roster · chat · panel · rail) with
 * the design's three (sidebar · chat · panel, the rail now the panel's agent
 * mode). That is a change to the shell the app opens on, so the shell it
 * replaces stays reachable for one release — and reachable means one variable an
 * operator can set at 2am, not a rebuild.
 *
 * WHY THIS MODULE IS IN `@worksmith/protocol`, exactly as
 * `transcript-read-model-stages.ts` argues for itself: the flag is READ in the
 * renderer, which has no environment, and RESOLVED in main, which has one. The
 * vocabulary is therefore something two processes must spell identically, and a
 * second definition of "which layout" — one per host — is a second definition of
 * the rollback position, which is the one thing a rollback switch may not have.
 *
 * WHICH WAY ROUND THE DEFAULT SITS, and how it differs from the transcript flag.
 * There, "nothing stamped" is the rolled-back position, because the stages ship
 * ON and rolling back means turning them off. Here the DEFAULT is the new
 * layout, so main stamps the parameter only when an operator has asked for the
 * rollback, and an absent parameter reads as the default. Both rules are the
 * same underlying one — the renderer reads exactly what main resolved, and never
 * applies a default main did not — but they land on opposite sides, so it is
 * stated rather than inferred.
 *
 * NOTHING HOST-SPECIFIC LIVES HERE: this module never touches `process` or
 * `window`. Each host hands in its own source.
 */

import { searchParamValue } from './search-param.js';

/**
 * The two layouts.
 *
 * - `three-column` — the design (plan §1.1): sidebar 284 ⇄ / rail 88 · chat ·
 *   right panel 420/720, chat floor 440. THE DEFAULT.
 * - `four-column`  — the shell W2 replaced: roster · chat · panel · rail 404,
 *   chat floor 320, with the rail's yield/overlay tri-state.
 */
export const DESK_LAYOUTS = ['three-column', 'four-column'] as const;

export type DeskLayoutChoice = (typeof DESK_LAYOUTS)[number];

/** What an unset flag means — the design, which is what W2 ships. */
export const DESK_LAYOUT_DEFAULT: DeskLayoutChoice = 'three-column';

/** The one variable. Read by main; never by the renderer. */
export const DESK_LAYOUT_ENV = 'WORKSMITH_DESK_LAYOUT';

/**
 * The one query key. Main stamps the resolved choice onto the renderer document
 * at load time — the road every env-gated main→renderer behaviour in this app
 * already travels (`?vibrancy=1`, `?transcriptReadModel=…`): synchronous,
 * readable before first paint, and impossible to mistake for "the runtime has
 * not answered yet". A shell that had to wait on IPC to know which shell it is
 * would paint one layout and then the other, on every launch.
 */
export const DESK_LAYOUT_QUERY_PARAM = 'deskLayout';

/** Aliases an operator might reasonably type for the rollback. */
const FOUR_COLUMN_TOKENS: ReadonlySet<string> = new Set([
  'four-column',
  'four',
  '4',
  'legacy',
  'rollback',
]);

/** …and for the shipped position, so `=three-column` is not a typo that rolls back. */
const THREE_COLUMN_TOKENS: ReadonlySet<string> = new Set([
  'three-column',
  'three',
  '3',
  'design',
  'new',
]);

/**
 * Resolve the layout from a raw flag value.
 *
 * FAIL TO THE DEFAULT on anything unrecognised, which is the opposite direction
 * from the transcript flag's "fail closed" and for the same reason: a typo must
 * land on the position the product actually ships, never quietly on a shell that
 * is being kept alive for one release. An operator rolling back has to spell it.
 */
export function deskLayoutFromValue(raw: string | undefined): DeskLayoutChoice {
  if (raw === undefined) return DESK_LAYOUT_DEFAULT;
  const token = raw.trim().toLowerCase();
  if (token.length === 0) return DESK_LAYOUT_DEFAULT;
  if (FOUR_COLUMN_TOKENS.has(token)) return 'four-column';
  if (THREE_COLUMN_TOKENS.has(token)) return 'three-column';
  return DESK_LAYOUT_DEFAULT;
}

/** The main-side reader: hand in `process.env`. */
export function deskLayoutFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>
): DeskLayoutChoice {
  return deskLayoutFromValue(environment[DESK_LAYOUT_ENV]);
}

/**
 * The renderer-side reader: hand in `window.location.search`.
 *
 * An absent parameter is the DEFAULT (see the header): main stamps only the
 * rollback, so nothing to read means nothing was rolled back.
 */
export function deskLayoutFromSearch(search: string): DeskLayoutChoice {
  return deskLayoutFromValue(searchParamValue(search, DESK_LAYOUT_QUERY_PARAM));
}

/**
 * What main stamps onto the renderer document — empty for the default, so the
 * shipped position adds no query parameter at all and the renderer's parse of an
 * absent value is the same code path as an explicit `three-column`.
 */
export function deskLayoutSearchValue(layout: DeskLayoutChoice): string {
  return layout === DESK_LAYOUT_DEFAULT ? '' : layout;
}
