import { describe, expect, it } from 'vitest';

import {
  EXPLICIT_TEACH_PERSISTENCE_LIMIT,
  extractEligibleTeachCandidates,
  extractPersistableTeachCandidates,
  extractTeachCandidates,
} from '../teach-signal.js';

describe('extractTeachCandidates', () => {
  it('extracts explicit Remember: facts', () => {
    const candidates = extractTeachCandidates('Remember: the fiscal year starts in July');
    expect(candidates).toEqual([{ content: 'the fiscal year starts in July', correction: false }]);
  });

  it('extracts multiple Remember lines preserving order', () => {
    const prompt = ['Remember: Alice runs sales', 'noise', 'Remember: Bob runs support'].join('\n');
    expect(extractTeachCandidates(prompt).map((c) => c.content)).toEqual([
      'Alice runs sales',
      'Bob runs support',
    ]);
  });

  it('extracts correction openers with the correction flag', () => {
    expect(extractTeachCandidates('Correction: the office is in Berlin')).toEqual([
      { content: 'the office is in Berlin', correction: true },
    ]);
    expect(extractTeachCandidates('Actually, we ship on Fridays')).toEqual([
      { content: 'we ship on Fridays', correction: true },
    ]);
    expect(extractTeachCandidates('No longer using the old vendor')).toEqual([
      { content: 'using the old vendor', correction: true },
    ]);
  });

  it('ignores prose without a teach marker', () => {
    expect(extractTeachCandidates('what is the weather today?')).toEqual([]);
    expect(extractTeachCandidates('I would never actually do that mid sentence')).toEqual([]);
  });

  describe('natural imperative teach phrasing', () => {
    const contents = (prompt: string): readonly string[] =>
      extractTeachCandidates(prompt).map((candidate) => candidate.content);

    it.each([
      ['remember that my favorite color is teal', 'my favorite color is teal'],
      ['Remember my favorite color is teal', 'my favorite color is teal'],
      ['remember, my favorite color is teal', 'my favorite color is teal'],
      ['please remember my favorite color is teal', 'my favorite color is teal'],
      ['E2E-live: remember that my favorite color is teal', 'my favorite color is teal'],
      ['Hi, remember that Alice runs sales.', 'Alice runs sales'],
      ["don't forget the office is in Berlin", 'the office is in Berlin'],
      ['Do not forget that we ship on Fridays!', 'we ship on Fridays'],
      ['Also, please remember about the Net 30 terms', 'the Net 30 terms'],
    ])('extracts %j', (prompt, expected) => {
      expect(extractTeachCandidates(prompt)).toEqual([{ content: expected, correction: false }]);
    });

    it.each([
      'I remember when we shipped v1',
      'Do you remember my favorite color?',
      'Can you remember that my favorite color is teal?',
      'The agent will remember that setting',
      "I don't remember what you said",
      'remember to buy milk',
      "don't forget to call Alice",
      'Please remind me to remember that thing',
    ])('ignores %j', (prompt) => {
      expect(extractTeachCandidates(prompt)).toEqual([]);
    });

    it('does not double-promote the same fact taught twice', () => {
      const prompt = [
        'Remember: the office is in Berlin.',
        'remember that the office is in Berlin',
      ].join('\n');
      // The canonical spelling is first-seen, so it is the one kept.
      expect(contents(prompt)).toEqual(['the office is in Berlin.']);
    });

    it('keeps a natural correction flagged as a correction', () => {
      const prompt = 'Actually, remember that the office is in Berlin';
      expect(extractTeachCandidates(prompt)).toEqual([
        { content: 'the office is in Berlin', correction: true },
      ]);
    });
  });

  // CL-842: people teach by saying the fact, then "Remember that." Every agent
  // stored the word "that" (twice: inline and curation). A marker whose object
  // only points back resolves to the sentence it points at, in the same message.
  describe('pointer-back teaches ("…Remember that.")', () => {
    const contents = (prompt: string): readonly string[] =>
      extractTeachCandidates(prompt).map((candidate) => candidate.content);

    it.each([
      [
        'We sell about 40 flat whites on Mondays. Remember that.',
        'We sell about 40 flat whites on Mondays',
      ],
      [
        'We sell about 40 flat whites on Mondays.\nRemember that.',
        'We sell about 40 flat whites on Mondays',
      ],
      [
        'We sell about 40 flat whites on Mondays.\n\nRemember that',
        'We sell about 40 flat whites on Mondays',
      ],
      [
        'Our fiscal year ends in March. Remember that. Reply briefly.',
        'Our fiscal year ends in March',
      ],
      ['Hi there. The shop opens at 7am! Please remember this.', 'The shop opens at 7am'],
      ['Deliveries come on Tuesdays. Remember all that.', 'Deliveries come on Tuesdays'],
      ['Deliveries come on Tuesdays. Remember it for later.', 'Deliveries come on Tuesdays'],
      ['Deliveries come on Tuesdays. Remember this for me, please.', 'Deliveries come on Tuesdays'],
      ["Deliveries come on Tuesdays. Don't forget that!", 'Deliveries come on Tuesdays'],
    ])('resolves %j to %j', (prompt, expected) => {
      expect(extractTeachCandidates(prompt)).toEqual([{ content: expected, correction: false }]);
    });

    it.each([
      'Remember that.',
      'remember this',
      'Remember: that.',
      'Hi, remember that.',
      'Is the shop open on Sundays? Remember that.',
      'Is the shop open on Sundays?\nRemember that.',
      'Actually, remember that.',
    ])('stores nothing for %j (no fact to point back to)', (prompt) => {
      expect(contents(prompt)).toEqual([]);
    });

    it('keeps the colon form, which points forward to the fact', () => {
      expect(contents('Please remember this for me: invoices are due on the 5th.')).toEqual([
        'invoices are due on the 5th',
      ]);
    });

    it('keeps "remember that <fact>" and task reminders unchanged', () => {
      expect(contents('remember that the office is in Leeds')).toEqual(['the office is in Leeds']);
      expect(contents('Stock is low. Remember to order milk.')).toEqual([]);
    });

    it('persists the resolved fact through the inline write predicate', () => {
      expect(
        extractPersistableTeachCandidates('We sell about 40 flat whites on Mondays. Remember that.')
      ).toEqual([{ content: 'We sell about 40 flat whites on Mondays', correction: false }]);
    });
  });

  describe('response-directive bounding', () => {
    // QA 2026-08-04: `remember that our test fiscal year ends in March. Reply
    // briefly.` persisted the response instruction inside the durable memory row
    // (runtime db item memory-acbd7e93). The fact must stop before a trailing
    // sentence that tells the assistant HOW to respond.
    it('bounds the QA-reproduced natural teach before "Reply briefly."', () => {
      expect(
        extractTeachCandidates('remember that our test fiscal year ends in March. Reply briefly.')
      ).toEqual([{ content: 'our test fiscal year ends in March', correction: false }]);
    });

    it.each([
      ['Remember: the office is in Berlin. Respond in one sentence.', 'the office is in Berlin'],
      ['remember the fiscal year ends in March. Keep it short.', 'the fiscal year ends in March'],
      ["don't forget the office is in Berlin. No need to reply.", 'the office is in Berlin'],
      ['remember that we ship on Fridays. Please answer briefly.', 'we ship on Fridays'],
      ['remember that clients like fast replies. Reply briefly', 'clients like fast replies'],
      ['remember that X is true. Be concise.', 'X is true'],
      [
        'remember that our slogan is Do it right. Reply briefly. Thanks.',
        'our slogan is Do it right',
      ],
    ])('bounds %j to %j', (prompt, expected) => {
      expect(extractTeachCandidates(prompt).map((candidate) => candidate.content)).toEqual([
        expected,
      ]);
    });

    it('bounds a correction before a response directive', () => {
      expect(extractTeachCandidates('Actually, we ship on Thursdays. Answer briefly.')).toEqual([
        { content: 'we ship on Thursdays', correction: true },
      ]);
    });

    it.each([
      // A second factual sentence is part of the fact, not a directive.
      ['remember that Alice runs sales. Bob runs support.', 'Alice runs sales. Bob runs support'],
      // Directive verbs can also be attributive nouns. These sentences describe
      // durable facts; they do not tell the assistant how to answer this turn.
      [
        'Remember: the support portal is in Notion. Reply rates are reviewed monthly',
        'the support portal is in Notion. Reply rates are reviewed monthly',
      ],
      [
        'remember that the answer key is private. Answer keys rotate quarterly',
        'the answer key is private. Answer keys rotate quarterly',
      ],
      // A semicolon can join one durable policy; it is not a safe boundary for
      // stripping what merely looks like a response directive.
      [
        'Remember: Our support policy is urgent tickets; reply within one hour.',
        'Our support policy is urgent tickets; reply within one hour.',
      ],
      // A comma-joined clause can BE the fact (a standing rule); commas are not
      // sentence boundaries for directive bounding.
      ['remember that when emailing Bob, reply briefly', 'when emailing Bob, reply briefly'],
      // A directive-only teach is deliberate: the user asked to remember it.
      ['remember that you should reply briefly', 'you should reply briefly'],
      // Noun uses of directive verbs stay part of the fact.
      [
        'Remember: the office is in Berlin. Answers are due Friday',
        'the office is in Berlin. Answers are due Friday',
      ],
      ['remember that X holds. Confirmation is automatic', 'X holds. Confirmation is automatic'],
    ])('keeps %j whole', (prompt, expected) => {
      expect(extractTeachCandidates(prompt).map((candidate) => candidate.content)).toEqual([
        expected,
      ]);
    });

    it.each([
      [
        'remember that our fiscal year ends in March. Keep your reply under ten words.',
        'our fiscal year ends in March',
      ],
      [
        'remember that our fiscal year ends in March. Provide a one-sentence answer.',
        'our fiscal year ends in March',
      ],
    ])('bounds the common response directive in %j', (prompt, expected) => {
      expect(extractTeachCandidates(prompt).map((candidate) => candidate.content)).toEqual([
        expected,
      ]);
    });
  });

  describe('extractEligibleTeachCandidates', () => {
    it('keeps only candidates whose content passes the memory quality guard', () => {
      const prompt = [
        `Remember: ${'x'.repeat(1_201)}`,
        'Remember: the fiscal year starts in July',
      ].join('\n');
      expect(extractEligibleTeachCandidates(prompt).map((candidate) => candidate.content)).toEqual([
        'the fiscal year starts in July',
      ]);
    });

    it('is empty when the prompt carries no teach signal', () => {
      expect(extractEligibleTeachCandidates('what is the weather today?')).toEqual([]);
      expect(extractEligibleTeachCandidates('remember to buy milk')).toEqual([]);
    });
  });

  describe('extractPersistableTeachCandidates', () => {
    it('caps the shared prompt-disclosure and inline-write candidate set', () => {
      const prompt = Array.from(
        { length: EXPLICIT_TEACH_PERSISTENCE_LIMIT + 1 },
        (_, index) => `Remember: durable fact ${index + 1}`
      ).join('\n');

      expect(extractPersistableTeachCandidates(prompt).map(({ content }) => content)).toEqual([
        'durable fact 1',
        'durable fact 2',
        'durable fact 3',
      ]);
    });
  });

  it('de-duplicates by content, correction winning over plain remember', () => {
    const prompt = [
      'Remember: the office is in Berlin',
      'Correction: the office is in Berlin',
    ].join('\n');
    const candidates = extractTeachCandidates(prompt);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toEqual({ content: 'the office is in Berlin', correction: true });
  });
});
