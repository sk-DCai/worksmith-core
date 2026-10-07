// THE RATIFIED WHAT-SURVIVES POLICY (L5d).
//
// Compaction is the one operation in the runtime that deliberately destroys
// context, so what it may NOT destroy has to be written down somewhere a test
// can read. {@link COMPACTION_SURVIVAL_POLICY} is that table. Each row names a
// class of content, the tier it survives at, and — the part that makes it more
// than a comment — WHERE the tier is enforced. A tier with no enforcement site
// is a promise; a tier with one is a property.
//
// THE FOUR TIERS, AND WHY THE FIRST ONE IS THE IMPORTANT ONE.
//
//   outside_context   Never in the compactable surface at all. Rebuilt from a
//                     durable store on every single turn, so compaction cannot
//                     reach it even in principle. Taught memory is here.
//   replayed_verbatim In the request but not in `messages`: `instructions` and
//                     `tools` are separate fields that `prepareAgentTurn`
//                     re-renders per turn, and `summarizeHistory` only ever sees
//                     `messages`.
//   carried_forward   IN the compressed region, but harvested out of it and
//                     re-attached to the summary verbatim. This is the tier that
//                     needed building: a summary is model-written prose and
//                     cannot be relied on to reproduce an exact path or an
//                     artifact title, so the references are extracted
//                     structurally instead of hoped for.
//   compressed        Replaced by the summary. Old turns and — first, and for
//                     free — tool transcripts.
//
// WHY TAUGHT MEMORY IS SAFE, STATED PRECISELY. `prepareAgentTurn` calls
// `ports.memoryRead.recallDigest(...)` on every turn and folds the result into
// that turn's volatile block on the newest user message (L2-3; see
// `loadPromptContext` and `default-prompt-builder`), so every turn re-reads it
// from the store. Compaction's only inputs are `messages`, and its
// only durable write is `transcript_summaries`. There is no path from a
// compaction to `memory_items`: not a delete, not an update, not a read. A fact
// taught in turn 3 is recalled in turn 300 from the store, not from the surface.
//
// WITHIN a turn the block lives on the surface, so a compaction mid-run can cut
// the message that carries it. `carryTurnContext` (turn-context-carry.ts) puts
// the same bytes back on the summary framing, so for the rest of that run the
// model keeps its memory, clock and skill body exactly as the turn began; the
// next turn re-recalls onto its own message. Either way every dispatched surface
// carries this turn's block exactly once.
// `compaction-end-to-end.test.ts` asserts it against the real turn loop by
// counting memory-port calls, which is the only way to assert an absence.

import type { ModelMessage } from 'ai';

/** How a class of content survives compaction. See the header. */
export type SurvivalTier =
  | 'outside_context'
  | 'replayed_verbatim'
  | 'carried_forward'
  | 'compressed';

export interface SurvivalRule {
  /** The content class, in the vocabulary the product uses for it. */
  readonly content: string;
  readonly tier: SurvivalTier;
  /** The module that makes the tier true. A rule with no site is not ratified. */
  readonly enforcedAt: string;
}

/**
 * The ratified policy. Ordered most-protected first.
 *
 * This constant is the contract L5d was asked to ratify; `compaction-policy.test.ts`
 * walks it and fails if a row loses its enforcement site.
 */
export const COMPACTION_SURVIVAL_POLICY: readonly SurvivalRule[] = [
  {
    content: 'taught memory (facts, corrections, supersedes)',
    tier: 'outside_context',
    enforcedAt: 'turn-preparation.ts loadPromptContext -> memoryRead.recallDigest',
  },
  {
    content: 'memory digests and user-pinned facts',
    tier: 'outside_context',
    enforcedAt: 'default-prompt-builder.ts volatile block, re-recalled every turn',
  },
  {
    content: 'agent instructions and persona',
    tier: 'replayed_verbatim',
    enforcedAt: 'turn-preparation.ts resolvePrompt -> PreparedAgentTurn.instructions',
  },
  {
    content: 'tool roster and tool definitions',
    tier: 'replayed_verbatim',
    enforcedAt: 'turn-preparation.ts PreparedAgentTurn.tools',
  },
  {
    content: 'recent turns (the retained tail)',
    tier: 'replayed_verbatim',
    enforcedAt: 'turn-compaction.ts selectCompactionCut',
  },
  {
    // Costs one cache miss at the compaction, none after: the carried bytes are
    // identical at every later step, so the prefix through the framing caches again.
    content: "this turn's context block, within the turn (recall, clock, skill body)",
    tier: 'carried_forward',
    enforcedAt: 'turn-context-carry.ts carryTurnContext',
  },
  {
    content: 'artifact references and file paths from compressed turns',
    tier: 'carried_forward',
    enforcedAt: 'compaction-survival.ts extractCompactionResidue',
  },
  {
    content: 'tool results (compressed FIRST, before any turn is cut)',
    tier: 'compressed',
    enforcedAt: 'tool-result-pruner.ts pruneToolResults',
  },
  {
    content: 'old turns beyond the retained tail',
    tier: 'compressed',
    enforcedAt: 'turn-compaction.ts summarizeHistory',
  },
];

/** How many references the carried-forward block may hold before it stops being cheap. */
export const MAX_CARRIED_REFERENCES = 32;
/** Per-reference character cap. A path longer than this is elided in the middle. */
export const MAX_REFERENCE_CHARACTERS = 200;

/** The heading the carried-forward block renders under, inside the summary text. */
export const RESIDUE_HEADING = '## Preserved References (verbatim, not summarized)';

/**
 * The fence `assembleStepContext` wraps the assembled summary in. Owned here so
 * the residue re-parser can recognize the ONE message it may read a block back
 * from — the prior summary this module's own rendering went into.
 */
export const SUMMARY_OPEN = '<UNTRUSTED_HISTORY_SUMMARY>';
export const SUMMARY_CLOSE = '</UNTRUSTED_HISTORY_SUMMARY>';

/**
 * Whether a region message is the prior summary as `assembleStepContext`
 * authored it: the exact envelope, nothing before or after. Inbound user text
 * is not delimiter-escaped, so shape alone cannot be perfect proof — but
 * combined with the position-zero and role checks at the call site it reduces
 * the spoof to "the thread's very first message is a byte-exact forged
 * envelope", which pins nothing an attacker could not already put in prose
 * the model reads.
 */
function isPriorSummaryEnvelope(content: string): boolean {
  return content.startsWith(`${SUMMARY_OPEN}\n`) && content.endsWith(`\n${SUMMARY_CLOSE}`);
}

export type ArtifactReferenceKind = 'file' | 'artifact';

export interface ArtifactReference {
  readonly kind: ArtifactReferenceKind;
  /** A path for `file`; a title for `artifact`. */
  readonly value: string;
  /** The artifact's declared kind, when it declared one. */
  readonly detail?: string;
}

export interface CompactionResidue {
  readonly references: readonly ArtifactReference[];
  /** How many were found beyond {@link MAX_CARRIED_REFERENCES} and dropped. */
  readonly droppedCount: number;
}

export const EMPTY_RESIDUE: CompactionResidue = { references: [], droppedCount: 0 };

/** Keys a tool call uses to name the file it is about. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetPath'] as const;

const ARTIFACT_OPEN = /<artifact\b([^>]*)>/giu;
const ATTRIBUTE = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

function elide(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_REFERENCE_CHARACTERS) return trimmed;
  const half = Math.floor((MAX_REFERENCE_CHARACTERS - 1) / 2);
  return `${trimmed.slice(0, half)}…${trimmed.slice(trimmed.length - half)}`;
}

function attributesOf(raw: string): Readonly<Record<string, string>> {
  const entries: Array<readonly [string, string]> = [];
  ATTRIBUTE.lastIndex = 0;
  let match = ATTRIBUTE.exec(raw);
  while (match !== null) {
    const name = match[1];
    if (name !== undefined) entries.push([name, match[2] ?? match[3] ?? '']);
    match = ATTRIBUTE.exec(raw);
  }
  return Object.fromEntries(entries);
}

function collectArtifactTags(text: string, into: ArtifactReference[]): void {
  ARTIFACT_OPEN.lastIndex = 0;
  let match = ARTIFACT_OPEN.exec(text);
  while (match !== null) {
    const attributes = attributesOf(match[1] ?? '');
    const title = attributes.title ?? attributes.name ?? attributes.identifier;
    if (title !== undefined && title.trim().length > 0) {
      const detail = attributes.kind ?? attributes.type ?? attributes.mediaType;
      into.push({
        kind: 'artifact',
        value: elide(title),
        ...(detail === undefined ? {} : { detail: elide(detail) }),
      });
    }
    match = ARTIFACT_OPEN.exec(text);
  }
}

function collectPaths(value: unknown, into: ArtifactReference[], depth = 0): void {
  // Bounded walk: a tool result can be an arbitrarily nested vendor blob and
  // this runs on the compaction path of every long turn.
  if (depth > 4 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 64)) collectPaths(item, into, depth + 1);
    return;
  }
  const record = value as Readonly<Record<string, unknown>>;
  for (const key of PATH_KEYS) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      into.push({ kind: 'file', value: elide(candidate) });
    }
  }
  for (const nested of Object.values(record).slice(0, 32)) {
    collectPaths(nested, into, depth + 1);
  }
}

function textOf(part: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof part.text === 'string') return part.text;
  const output = part.output;
  if (output !== null && typeof output === 'object') {
    const value = (output as { readonly value?: unknown }).value;
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * Harvest the references a summary must not be trusted to reproduce.
 *
 * ONLY STRUCTURE IS READ, never prose. A path is taken from a tool call's own
 * argument object and an artifact from its own opening tag — both are places
 * where the value is already a field rather than a sentence. Scanning free text
 * for things that look like paths was the obvious alternative and is wrong here:
 * it would carry forward every `/usr/bin` a model mentioned in passing and, more
 * to the point, would let the compressed region's own text decide what gets
 * pinned into the next prompt.
 */
export function extractCompactionResidue(region: readonly ModelMessage[]): CompactionResidue {
  const found: ArtifactReference[] = [];
  let carriedDropped = 0;
  for (const [index, message] of region.entries()) {
    const content = (message as { readonly content?: unknown }).content;
    if (typeof content === 'string') {
      // A prior summary is an ordinary region message on the NEXT compaction,
      // and its Preserved References block is the one piece of prose this
      // module wrote itself — parsed back so a pin survives every compaction,
      // not just the one that made it. But ONLY from that message: the prior
      // summary is what `assembleStepContext` prepends, so it can only ever
      // head the region, inside the summary envelope, as a user message. Any
      // other message carrying the heading is prose choosing its own pins —
      // the exact thing the structural collectors below exist to refuse
      // (deep-review S2).
      if (
        index === 0 &&
        (message as { readonly role?: unknown }).role === 'user' &&
        isPriorSummaryEnvelope(content)
      ) {
        carriedDropped += collectResidueBlock(content, found);
      }
      collectArtifactTags(content, found);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      if (raw === null || typeof raw !== 'object') continue;
      const part = raw as Readonly<Record<string, unknown>>;
      if (part.type === 'tool-call') collectPaths(part.input, found, 1);
      if (part.type === 'tool-result') collectPaths(part.output, found, 1);
      const text = textOf(part);
      if (text !== undefined) collectArtifactTags(text, found);
    }
  }
  const seen = new Set<string>();
  const references: ArtifactReference[] = [];
  let droppedCount = carriedDropped;
  for (const reference of found) {
    const identity = JSON.stringify([reference.kind, reference.value]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (references.length >= MAX_CARRIED_REFERENCES) {
      droppedCount += 1;
      continue;
    }
    references.push(reference);
  }
  return { references, droppedCount };
}

/**
 * The carried-forward block, as Markdown appended to the summary text.
 *
 * A MARKDOWN SECTION AND NOT A NEW XML FENCE, deliberately. The assembled
 * summary already travels inside `<UNTRUSTED_HISTORY_SUMMARY>` and
 * `assembleStepContext` escapes that one delimiter; a second tag would need its
 * own escaping or it becomes a smuggling seam for a path the model itself chose.
 * Inside the existing fence the block is data, exactly like the prose above it.
 */
const RESIDUE_FILE_LINE = /^- file: (.+)$/u;
const RESIDUE_ARTIFACT_LINE = /^- artifact: (.+?)(?: \((.+)\))?$/u;
const RESIDUE_DROPPED_LINE = /^- …and (\d+) more, not listed$/u;

/**
 * Read a previously rendered residue block back into references, so
 * `carried_forward` survives repeated compactions instead of exactly one.
 * Returns the count a prior block itself reported as dropped.
 */
function collectResidueBlock(text: string, found: ArtifactReference[]): number {
  // The LAST occurrence: `withCarriedReferences` appends the block at the end,
  // so a heading the summarizer happened to quote earlier in its own prose
  // cannot preempt the authored block.
  const headingAt = text.lastIndexOf(RESIDUE_HEADING);
  if (headingAt === -1) return 0;
  let dropped = 0;
  const lines = text.slice(headingAt + RESIDUE_HEADING.length).split('\n');
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const file = RESIDUE_FILE_LINE.exec(line);
    if (file?.[1] !== undefined) {
      found.push({ kind: 'file', value: file[1] });
      continue;
    }
    const artifact = RESIDUE_ARTIFACT_LINE.exec(line);
    if (artifact?.[1] !== undefined) {
      found.push({
        kind: 'artifact',
        value: artifact[1],
        ...(artifact[2] === undefined ? {} : { detail: artifact[2] }),
      });
      continue;
    }
    const droppedLine = RESIDUE_DROPPED_LINE.exec(line);
    if (droppedLine?.[1] !== undefined) {
      dropped += Number.parseInt(droppedLine[1], 10);
      continue;
    }
    break;
  }
  return dropped;
}

export function renderResidueBlock(residue: CompactionResidue): string {
  if (residue.references.length === 0) return '';
  const lines = residue.references.map((reference) =>
    reference.kind === 'file'
      ? `- file: ${reference.value}`
      : `- artifact: ${reference.value}${reference.detail === undefined ? '' : ` (${reference.detail})`}`
  );
  if (residue.droppedCount > 0) {
    lines.push(`- …and ${residue.droppedCount} more, not listed`);
  }
  return `${RESIDUE_HEADING}\n${lines.join('\n')}`;
}

/** Summary text plus its carried-forward references, in the order they are read. */
export function withCarriedReferences(summaryText: string, residue: CompactionResidue): string {
  const block = renderResidueBlock(residue);
  if (block.length === 0) return summaryText;
  return `${summaryText.trimEnd()}\n\n${block}`;
}
