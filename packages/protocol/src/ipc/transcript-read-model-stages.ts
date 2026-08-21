/**
 * The reader cutover flag — C-34's four stages and C-35's rollback (transcript
 * RFC §11; plan §7 W1 "Rollback: W1a/W1b are additive (flag
 * `transcript_read_model`)").
 *
 * C-34 flips readers ONE AT A TIME, in a fixed order, because the four have
 * opposite failure modes: a regression in the renderers, the room preview or a
 * new `transcript:*` consumer is visible the moment somebody looks, while a
 * regression in `loadHistory` is invisible until the model answers the wrong
 * question. C-35's rollback is therefore the same list backwards —
 * `loadHistory` first. Both are stated HERE, once, as data: an order that lives
 * only in prose is an order the next operator has to rediscover at 2am.
 *
 * WHY THIS MODULE IS IN `@worksmith/protocol` RATHER THAN BESIDE
 * `transcript-writers-flag.ts`. The writers' flag has ONE reader — three seams
 * inside the utility process, all of which can read `process.env`. This one does
 * not: stages 1–3 are consumed in the RENDERER, which has no environment and no
 * SQLite, and stage 4 in the utility, which has both. The stage vocabulary is
 * therefore something two processes must spell identically, which is exactly
 * what this package is for (the same argument `transcript-message.ts` makes for
 * the append-key vocabulary). A second definition of "which stages are on" —
 * one per host — is a second definition of "off", and the whole point of a
 * rollback switch is that there is only one.
 *
 * NOTHING HOST-SPECIFIC LIVES HERE. This module never touches `process` or
 * `window`: each host hands in its own source — `process.env` in main and the
 * utility, `window.location.search` in the renderer — so the module stays a
 * pure-Zod-leaf citizen and is safe in a browser bundle.
 *
 * DEFAULT TODAY: every stage OFF. Nothing consumes the read model yet, and a
 * cutover flag that ships on is not a cutover, it IS the cutover.
 */

/**
 * The four stages, in C-34's cutover order. The array order is load-bearing:
 * {@link TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER} is derived from it rather than
 * respelled, so the two can never disagree.
 *
 * - `renderers`     — (1) `task-view.tsx` and `desk-group-chat.tsx` + follower,
 *                     together, behind one shared read model so they cannot
 *                     drift mid-cutover.
 * - `room-preview`  — (2) the group room's preview line.
 * - `consumers`     — (3) new `transcript:listWindow` / `transcript:resolveMessage`
 *                     consumers.
 * - `load-history`  — (4) `loadHistory`, the model's own context window. LAST in,
 *                     FIRST out.
 */
export const TRANSCRIPT_READ_MODEL_STAGES = [
  'renderers',
  'room-preview',
  'consumers',
  'load-history',
] as const;

export type TranscriptReadModelStage = (typeof TRANSCRIPT_READ_MODEL_STAGES)[number];

/** Which stages read the new model. Total by construction — no stage is "unset". */
export type TranscriptReadModelStages = Readonly<Record<TranscriptReadModelStage, boolean>>;

/**
 * C-35's rollback order: the cutover order reversed, `loadHistory` first.
 * DERIVED, never typed out a second time.
 */
export const TRANSCRIPT_READ_MODEL_ROLLBACK_ORDER: readonly TranscriptReadModelStage[] =
  Object.freeze([...TRANSCRIPT_READ_MODEL_STAGES].reverse());

const stagesWhere = (
  predicate: (stage: TranscriptReadModelStage) => boolean
): TranscriptReadModelStages =>
  Object.freeze(
    Object.fromEntries(
      TRANSCRIPT_READ_MODEL_STAGES.map((stage) => [stage, predicate(stage)])
    ) as Record<TranscriptReadModelStage, boolean>
  );

/** Every stage off — today's shipped position, and what an unset flag means. */
export const TRANSCRIPT_READ_MODEL_DEFAULTS: TranscriptReadModelStages = stagesWhere(() => false);

/** The one variable. Read by main and by the utility; never by the renderer. */
export const TRANSCRIPT_READ_MODEL_ENV = 'WORKSMITH_TRANSCRIPT_READ_MODEL';

/**
 * The one query key. Main stamps the resolved stages onto the renderer document
 * at load time, which is how the ONLY existing env-gated main→renderer
 * behaviour already travels (`?vibrancy=1`, `renderer/lib/native-vibrancy.ts`):
 * synchronous, available before first paint, and impossible to read as "the
 * runtime has not answered yet".
 */
export const TRANSCRIPT_READ_MODEL_QUERY_PARAM = 'transcriptReadModel';

/** Turn every stage on. Spelled once so an operator has a short way to say it. */
const ALL_TOKEN = 'all';
/** Turn every stage off, explicitly — the same answer an unset flag gives. */
const NONE_TOKENS: ReadonlySet<string> = new Set(['none', 'off', 'no', 'false', '0']);
/** `through:<stage>` — that stage and every EARLIER one, i.e. "cut over this far". */
const THROUGH_PREFIX = 'through:';

const stageIndex = (token: string): number =>
  (TRANSCRIPT_READ_MODEL_STAGES as readonly string[]).indexOf(token);

/**
 * Resolve the stage set from a raw flag value.
 *
 * GRAMMAR, kept small enough to type correctly under pressure:
 *   - unset / empty / `none` `off` `no` `false` `0` → every stage off
 *   - `all`                                         → every stage on
 *   - `through:<stage>`                             → that stage and every earlier one
 *   - a comma- or space-separated list of stage names → exactly those
 * Tokens may be combined; the result is the union.
 *
 * FAIL CLOSED ON NONSENSE. An unrecognised token enables nothing. The only
 * thing a typo could otherwise do is switch on a stage the operator did not
 * name, and this flag exists to be trusted in the direction of "off".
 */
export function transcriptReadModelStages(raw: string | undefined): TranscriptReadModelStages {
  if (raw === undefined) return TRANSCRIPT_READ_MODEL_DEFAULTS;
  const tokens = raw
    .split(/[\s,]+/u)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return TRANSCRIPT_READ_MODEL_DEFAULTS;
  if (tokens.some((token) => NONE_TOKENS.has(token))) return TRANSCRIPT_READ_MODEL_DEFAULTS;
  const enabled = new Set<TranscriptReadModelStage>();
  for (const token of tokens) {
    if (token === ALL_TOKEN) {
      for (const stage of TRANSCRIPT_READ_MODEL_STAGES) enabled.add(stage);
      continue;
    }
    if (token.startsWith(THROUGH_PREFIX)) {
      const limit = stageIndex(token.slice(THROUGH_PREFIX.length));
      if (limit < 0) continue;
      for (const stage of TRANSCRIPT_READ_MODEL_STAGES.slice(0, limit + 1)) enabled.add(stage);
      continue;
    }
    const index = stageIndex(token);
    if (index >= 0) enabled.add(TRANSCRIPT_READ_MODEL_STAGES[index] as TranscriptReadModelStage);
  }
  return stagesWhere((stage) => enabled.has(stage));
}

/**
 * The utility-side and main-side reader: hand in `process.env`. Kept as a
 * parameter rather than reached for, so this module never references a host
 * global and a test never has to mutate the real environment.
 */
export function transcriptReadModelStagesFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>
): TranscriptReadModelStages {
  return transcriptReadModelStages(environment[TRANSCRIPT_READ_MODEL_ENV]);
}

/**
 * One query value out of a raw search string, without `URLSearchParams`: this
 * package's `lib` is the ECMAScript core alone — no DOM, no Node — which is what
 * "pure-Zod leaf" costs and buys. Percent- and `+`-decoding are done the way a
 * form-encoded query is defined, so the parse agrees with the browser's.
 */
function searchParamValue(search: string, key: string): string | undefined {
  const query = search.startsWith('?') ? search.slice(1) : search;
  const decode = (part: string): string => {
    try {
      return decodeURIComponent(part.replace(/\+/gu, ' '));
    } catch {
      return part;
    }
  };
  for (const pair of query.split('&')) {
    if (pair.length === 0) continue;
    const separator = pair.indexOf('=');
    const name = separator < 0 ? pair : pair.slice(0, separator);
    if (decode(name) !== key) continue;
    return separator < 0 ? '' : decode(pair.slice(separator + 1));
  }
  return undefined;
}

/**
 * The renderer-side reader: hand in `window.location.search`. Mirrors
 * `applyNativeVibrancyClass`, which reads its own handshake the same way.
 */
export function transcriptReadModelStagesFromSearch(search: string): TranscriptReadModelStages {
  return transcriptReadModelStages(searchParamValue(search, TRANSCRIPT_READ_MODEL_QUERY_PARAM));
}

/**
 * What main stamps onto the renderer document — the enabled stage names, in
 * cutover order. Empty when every stage is off, so the shipped default adds no
 * query parameter at all and the renderer's parse of an absent value is the
 * same code path as an explicit `none`.
 */
export function transcriptReadModelSearchValue(stages: TranscriptReadModelStages): string {
  return TRANSCRIPT_READ_MODEL_STAGES.filter((stage) => stages[stage]).join(',');
}
