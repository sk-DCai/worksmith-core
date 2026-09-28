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
// (first or second person), or reads as a preference, stays agent-scoped. So does
// a fact about a named person's own life, told in the third person: their health
// or family ("Sam is allergic to nuts"), wherever it appears, and their likes or
// contact details when a name is attached ("Lena prefers tea", "Omar's mobile …").
// A classifier this simple errs toward keeping a fact private.

import { classifyTeachShape } from './teach-shape.js';

/** First- and second-person words: the fact is about the person or the agent. */
const PERSONAL_RE =
  /\b(?:i|i['’](?:m|ve|ll|d)|me|my|mine|myself|you|you['’](?:re|ve|ll|d)|your|yours|yourself)\b/iu;

/** Health and family: personal whoever they are about. */
const HEALTH_OR_FAMILY_RE =
  /\b(?:allerg\w*|asthma\w*|diabet\w*|pregnan\w*|medication\w*|medicine|illness|diagnos\w*|disabilit\w*|surgery|therapy|doctor|hospital|dietary|vegan|vegetarian|gluten|intoleran\w*|wife|husband|spouse|daughters?|sons?|child|children|kids|baby|mother|father|mum|mom|dad|parents|brothers?|sisters?|siblings?|girlfriend|boyfriend|grand(?:son|daughter|child|children|mother|father)s?|family|married|birthday|anniversary)\b/iu;

/** Likes and contact details: personal when a named person is attached. */
const PREFERENCE_OR_CONTACT_RE =
  /\b(?:likes?|loves?|hates?|prefers?|dislikes?|enjoys?|favou?rite|phone|mobile|e-?mail|address|lives|home)\b/iu;

/** A capitalised word that can be a person's name ("Lena", "Omar's"). */
const CAPITALISED_RE = /\b[A-Z][a-z]+(?:['’]s)?\b/gu;

/** Capitalised words that are never a person: determiners, days and months. */
const NOT_A_NAME = new Set([
  'the',
  'this',
  'that',
  'these',
  'those',
  'our',
  'their',
  'his',
  'her',
  'its',
  'a',
  'an',
  'every',
  'each',
  'all',
  'any',
  'some',
  'no',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]);

const namesAPerson = (text: string): boolean =>
  (text.match(CAPITALISED_RE) ?? []).some(
    (word) => !NOT_A_NAME.has(word.replace(/['’]s$/u, '').toLowerCase())
  );

/** Whether a taught fact is about the project's work, and so shared on the project. */
export function isProjectFact(content: string): boolean {
  const normalized = content.normalize('NFKC').trim();
  if (normalized.length === 0) return false;
  if (classifyTeachShape(normalized) === 'preference') return false;
  if (PERSONAL_RE.test(normalized) || HEALTH_OR_FAMILY_RE.test(normalized)) return false;
  return !(PREFERENCE_OR_CONTACT_RE.test(normalized) && namesAPerson(normalized));
}
