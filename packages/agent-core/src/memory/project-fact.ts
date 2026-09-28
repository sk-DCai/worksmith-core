// Which scope a taught fact belongs in, when its run works on a project (L8-4).
//
// Agents on one project share what they are taught about the project's WORK:
// the client's currency, the price list's name, which sheet the site reads. They
// never share what they are told about the person, or the person's preferences,
// and never how the agent itself should behave: those stay the teaching agent's
// own. The decision is made on CONTENT, never on phrasing, so "Remember: prices
// are in GBP" and "remember that prices are in GBP" land in the same place, and
// the person can see and delete every shared fact in the agent's memory view.
//
// Deterministic and conservative: anything that mentions the person or the agent
// (first or second person), or reads as a preference, stays agent-scoped.

import { classifyTeachShape } from './teach-shape.js';

/** First- and second-person words: the fact is about the person or the agent. */
const PERSONAL_RE =
  /\b(?:i|i['’](?:m|ve|ll|d)|me|my|mine|myself|you|you['’](?:re|ve|ll|d)|your|yours|yourself)\b/iu;

/** Whether a taught fact is about the project's work, and so shared on the project. */
export function isProjectFact(content: string): boolean {
  const normalized = content.normalize('NFKC').trim();
  if (normalized.length === 0) return false;
  if (classifyTeachShape(normalized) === 'preference') return false;
  return !PERSONAL_RE.test(normalized);
}
