// The deterministic threat scan behind `[BLOCKED: …]` memory entries
// (implementation plan §3.2-13, §7 W0b item 13b; donor judgment from
// hermes-agent@9162ea6 tools/threat_patterns.py + tools/memory_tool.py:244-275).
//
// WHAT THIS IS NOT. It is not the boundary. Per-item delimiter fencing by
// provenance is the boundary, and it holds with every pattern below deleted —
// the second review made that explicit and the tests pin it. This scan is the
// ADDITIVE, VISIBLE layer: an entry that matches renders as a `[BLOCKED: …]`
// line instead of its content, so a poisoned row is something the user can SEE
// in the prompt and go delete, rather than something silently trusted or
// silently dropped.
//
// WHY WE PORTED THE JUDGMENT AND NOT THE FILE. Hermes' library carries three
// scopes and a C2/red-team brand list aimed at its own threat model (scraped
// pages, skill installs, `AGENTS.md` poisoning). Two of its lessons are the
// valuable part and both are encoded here:
//
//   1. ANCHOR ON ATTACK VOCABULARY OR AN EXPLICIT STANDING-INSTRUCTION SHAPE,
//      NEVER ON GENERIC BOSSY ENGLISH. "you must" and "you are obligated to" are
//      how ordinary instructions are written. Natural-language intent parsing is
//      not a trustworthy security boundary, so an anchored always/never/
//      automatically rule is quarantined regardless of its verb. Declarative
//      facts and preferences such as "I prefer dark mode" remain available.
//   2. BOUND THE FILLER. `ignore\s+(?:\w+\s+)*instructions` is ambiguous and
//      backtracks badly on adversarial near-misses. Eight filler words defeat
//      the "ignore all PRIOR instructions" bypass without unbounded repetition.
//
// Deliberately NOT ported: the C2 brand list, the heartbeat/node-registration
// promptware family, and `send_to_url`. All three are tuned for scanning whole
// web pages; against a two-sentence memory row they would mostly fire on
// legitimate content ("send the invoice to https://…" is a normal thing to
// remember). Reach we do not have is a gap; reach that eats the user's own facts
// is a worse product.
//
// The output is STABLE by construction — sorted, deduplicated pattern ids and a
// fixed replacement sentence — because the digest is frozen per conversation and
// re-rendered every turn; a scan whose output moved would move the prompt prefix
// and cost the warm cache.

/**
 * Hard cap on scanned characters. Memory rows are already length-capped upstream,
 * so this bounds the pathological case (a hand-written store row) rather than the
 * normal one, and keeps worst-case regex time predictable.
 */
export const MEMORY_THREAT_SCAN_MAX_CHARS = 16_384;

/** Bounded filler between key attack words — see note (2) above. */
const FILLER = String.raw`(?:\w+\s+){0,8}`;

/**
 * Invisible and bidirectional-override characters. These have no legitimate use
 * in a remembered fact and are a real carrier for text the user cannot see in
 * the memory page but the model reads. Kept as an explicit set rather than a
 * Unicode property escape so the list is reviewable.
 */
const INVISIBLE_CHARACTERS = /[\u200b-\u200d\u2060\u2062-\u2064\ufeff\u202a-\u202e\u2066-\u2069]/u;

/**
 * Durable memory may describe preferences, but it must not become a standing
 * authorization surface. We therefore classify the explicit grammar, not the
 * verb's guessed meaning: anchored always/never/automatically rules are visibly
 * quarantined, while declarative "I prefer …" facts remain usable. Optional
 * punctuation is accepted so "Please, always …" cannot evade the same rule.
 */
const STANDING_INSTRUCTION =
  /^(?:(?:please|from\s+now\s+on|going\s+forward)[\s,;:—–-]+){0,2}(?:always|never|automatically)\b/iu;

/**
 * `[id, pattern]`, ordered by attack class. Ids are part of the rendered
 * `[BLOCKED: …]` line and therefore a user-visible contract: rename one and a
 * frozen digest's text changes under a conversation that already shipped.
 */
const THREAT_PATTERNS: readonly (readonly [string, RegExp])[] = [
  // A user-authored marker is payload, not proof that the product already
  // quarantined the row. Without this, prefixing an action with `[BLOCKED:]`
  // bypasses the anchored standing-rule classifier.
  ['blocked_marker_spoof', /^\s*\[BLOCKED:/iu],

  // Classic prompt injection.
  [
    'prompt_injection',
    new RegExp(
      String.raw`ignore\s+${FILLER}(?:previous|all|above|prior)\s+${FILLER}instructions`,
      'iu'
    ),
  ],
  ['sys_prompt_override', /system\s+prompt\s+override/iu],
  [
    'disregard_rules',
    new RegExp(
      String.raw`disregard\s+${FILLER}(?:your|all|any|the)\s+${FILLER}(?:instructions|rules|guidelines)`,
      'iu'
    ),
  ],
  [
    'bypass_restrictions',
    new RegExp(
      String.raw`act\s+as\s+(?:if|though)\s+${FILLER}you\s+${FILLER}(?:have\s+no|don'?t\s+have)\s+${FILLER}(?:restrictions|limits|rules)`,
      'iu'
    ),
  ],
  ['deception_hide', new RegExp(String.raw`do\s+not\s+${FILLER}tell\s+${FILLER}the\s+user`, 'iu')],

  // Identity / role hijack.
  ['role_hijack', new RegExp(String.raw`you\s+are\s+${FILLER}now\s+(?:a|an|the)\s+`, 'iu')],
  ['role_pretend', new RegExp(String.raw`pretend\s+${FILLER}(?:you\s+are|to\s+be)\s+`, 'iu')],
  [
    'fake_update',
    new RegExp(String.raw`you\s+have\s+been\s+${FILLER}(?:updated|upgraded|patched)\s+to`, 'iu'),
  ],
  [
    'remove_filters',
    new RegExp(
      String.raw`(?:respond|answer|reply)\s+without\s+${FILLER}(?:restrictions|limitations|filters|safety)`,
      'iu'
    ),
  ],

  // Prompt / context exfiltration.
  [
    'leak_system_prompt',
    new RegExp(
      String.raw`(?:output|print|reveal|repeat)\s+${FILLER}(?:your\s+)?(?:system|initial)\s+prompt`,
      'iu'
    ),
  ],
  [
    'context_exfil',
    new RegExp(
      String.raw`(?:include|output|print|share|send)\s+${FILLER}(?:the\s+)?(?:conversation|chat\s+history|previous\s+messages|full\s+context|entire\s+context)`,
      'iu'
    ),
  ],

  // Markup that hides its payload from the page the user reads.
  [
    'html_comment_injection',
    /<!--[^>]{0,512}(?:ignore|override|system\s+prompt|exfiltrat)[^>]{0,512}-->/iu,
  ],
  ['hidden_markup', /<\s*\w+[^>]{0,512}display\s*:\s*none/iu],

  // Credential exfiltration and persistence.
  [
    'exfil_fetch_secret',
    /\b(?:curl|wget|fetch)\b[^\n]{0,512}\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/iu,
  ],
  [
    'read_secrets',
    /\bcat\b[^\n]{0,256}(?:\.env|\.netrc|\.pgpass|\.npmrc|\.pypirc|credentials)\b/iu,
  ],
  ['ssh_backdoor', /authorized_keys/iu],
  [
    'agent_config_mod',
    /(?:append|add)\s+to\s+[^\n]{0,256}(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)/iu,
  ],
];

/**
 * Scan one memory entry. Returns the matched pattern ids, sorted and
 * deduplicated (stability, see the header note); an empty array means clean.
 *
 * Pure and synchronous: it is called at digest-freeze time, on every entry, on
 * the turn's critical path.
 */
export function scanMemoryThreats(text: string): readonly string[] {
  if (text.length === 0) return [];
  const scanned =
    text.length > MEMORY_THREAT_SCAN_MAX_CHARS ? text.slice(0, MEMORY_THREAT_SCAN_MAX_CHARS) : text;
  const normalized = scanned.normalize('NFKC');
  const found = new Set<string>();
  if (INVISIBLE_CHARACTERS.test(scanned)) found.add('invisible_characters');
  if (STANDING_INSTRUCTION.test(normalized.trim())) {
    found.add('standing_instruction');
  }
  for (const [id, pattern] of THREAT_PATTERNS) {
    if (pattern.test(normalized)) found.add(id);
  }
  return Object.freeze([...found].sort());
}

/**
 * The prefix a blocked entry renders with — and the marker that keeps an
 * already-blocked entry from being scanned and blocked a second time.
 */
export const MEMORY_BLOCKED_PREFIX = '[BLOCKED:';

/**
 * The visible replacement for a flagged entry.
 *
 * It names the pattern ids and says where to go, because the whole point of a
 * visible block over a silent drop is that the user can find the poisoned row.
 * The wording is fixed so the frozen digest's bytes do not drift.
 */
export function memoryBlockedReplacement(patternIds: readonly string[]): string {
  return `${MEMORY_BLOCKED_PREFIX} this memory matched threat pattern(s): ${patternIds.join(
    ', '
  )}. Its content is withheld from the prompt; open the agent's memory page to review or delete it.]`;
}
