// The approval card for `web.fetch`. Same rules as the fs and shell cards
// (w3-design.md §D8/§E): banned-vocabulary-clean copy, no raw tool id, and the
// model never authors the sentence — the tool does.
//
// This card carries more weight than the others. For `fs.write` the folder
// grant is a real boundary and the card is a second opinion; here there is no
// host allowlist and no grant that says anything about origins, so the card IS
// the boundary. The user reading it is the allowlist. That is why the sentence
// names the SITE first rather than burying it in a full URL, and why the risk
// never drops below high.
//
// It cannot drift from what happens, for the same structural reason the shell
// card cannot (F-11): the card and the runner read the SAME `checkUrl`, so the
// origin quoted here is the origin the first hop is dispatched to.

import type { RiskProfile } from '@worksmith/protocol';
import { echoToolArgument } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import { checkUrl } from './url-policy.js';

/**
 * Longer than the fs cards' 40-character filter echo and shorter than the shell
 * card's 120: a URL is the whole subject, but the part that decides consent is
 * the origin, which is short. The path is shown as context, bounded.
 */
const MAX_ECHOED_URL_CHARS = 96;

const UNKNOWN_SITE = '(an unnamed address)';

/** What the summary needs, read defensively from unknown input. */
export interface FetchSummaryInput {
  readonly url?: unknown;
}

/**
 * The card copy for reading a web page.
 *
 * Always `high`. A fetch is not destructive and nothing on disk changes, so the
 * temptation is to call it medium — but risk here is not about damage to files.
 * It is that the agent contacts a third party the user has not chosen, tells
 * that party the user is looking, and brings back text that will sit in the
 * model's context. None of that is bounded by anything except this question.
 */
export function summarizeWebFetch(input: unknown): ToolSummary {
  const source = coerceFetchInput(input);
  const checked = checkUrl(source.url);

  if (checked.allowed) {
    const site = checked.url.hostname;
    const echoed = echoToolArgument(checked.url.href, MAX_ECHOED_URL_CHARS) ?? site;
    return {
      // The full URL, not just the site. Which PAGE matters to consent — a
      // reader who is happy for the agent to open a documentation site is not
      // thereby happy for it to open that site's account settings — and the
      // origin stays legible because it is at the front of what gets echoed.
      question: `Read the page at “${echoed}” and bring the text back?`,
      // The full href, not the raw input: `checkUrl` dropped the fragment and
      // refused any credentials, so this cannot echo a secret the model put in
      // the URL, and it is byte-for-byte what the first hop requests.
      redactedArgs: { url: checked.url.href, site },
      riskProfile: 'high' as RiskProfile,
      // The ORIGIN, not the full URL. A permission rule about a site should not
      // have to enumerate its pages, and the origin is the unit a future
      // per-site grant would be written in.
      target: checked.url.origin,
    };
  }

  // F-12's principle: never put a question to the user whose answer cannot
  // change the outcome. A refused URL is refused whatever they say. The gate
  // short-circuits this before a card is raised, but the decorator path can
  // still reach the summary, and "Read a page from 169.254.169.254?" over a
  // call that will be refused either way is F-11 pointed the other way.
  const attempted = echoToolArgument(attemptedUrl(source), MAX_ECHOED_URL_CHARS);
  const subject = attempted === null ? UNKNOWN_SITE : `“${attempted}”`;
  return {
    question: `The agent tried to open ${subject}, which is not one this agent may open. Let it keep going?`,
    redactedArgs: attempted === null ? {} : { url: attempted },
    riskProfile: 'high' as RiskProfile,
    target: attempted ?? UNKNOWN_SITE,
  };
}

/**
 * What the model asked for, before the policy had an opinion — with any
 * userinfo removed. A refused URL still gets echoed, and `user:hunter2@host` is
 * refused precisely BECAUSE it carries a credential, so echoing it verbatim
 * would print the secret onto the card and into the durable approval row.
 */
function attemptedUrl(source: FetchSummaryInput): string | null {
  if (typeof source.url !== 'string' || source.url.trim().length === 0) return null;
  return source.url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/iu, '$1');
}

/** Best-effort input extraction for the card; never throws on odd input. */
export function coerceFetchInput(input: unknown): FetchSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  return { url: (input as Record<string, unknown>).url };
}
