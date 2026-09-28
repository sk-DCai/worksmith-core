// L8-4: curation files a taught fact on the run's project when it is about the
// project's work, by CONTENT, whatever the teach phrasing; the person, their
// preferences and the agent itself always stay agent-scoped.

import { describe, expect, it } from 'vitest';
import { type CurationEvidenceRecord, curateEvidence } from '../curation.js';
import { isProjectFact } from '../project-fact.js';

const teach = (text: string, overrides: Partial<CurationEvidenceRecord> = {}) =>
  ({
    id: `ev-${text.length}`,
    agentId: 'agent-atlas',
    conversationId: 'conv-1',
    taskId: 'task-1',
    kind: 'user_message',
    title: 'User message',
    text: `User said: ${text}`,
    sourceRefs: [{ kind: 'message', id: 'msg-1' }],
    createdAt: 1_000,
    provenanceKind: 'taught',
    projectId: 'project-q3',
    ...overrides,
  }) satisfies CurationEvidenceRecord;

function draftOf(record: CurationEvidenceRecord) {
  const decision = curateEvidence([record]).decisions[0];
  if (decision?.kind !== 'promote') throw new Error('expected a promotion');
  return decision.draft;
}

describe('curation shares a project fact by content, not phrasing', () => {
  it.each([
    "Remember: the client's currency is GBP",
    "remember that the client's currency is GBP",
    "Don't forget the client's currency is GBP",
  ])('files "%s" on the project, authored by the agent taught it', (text) => {
    const draft = draftOf(teach(text));
    expect(draft.scope).toEqual({ kind: 'project', projectId: 'project-q3' });
    expect(draft.authorAgentId).toBe('agent-atlas');
    expect(draft.content).toMatch(/^the client's currency is GBP/u);
  });

  it.each([
    'Remember: I prefer short replies',
    'remember that I prefer short replies',
    'Remember: my daughter is called Mia',
    'remember that your tone should stay formal',
  ])('keeps "%s" in the agent’s own memory, whatever the phrasing', (text) => {
    const draft = draftOf(teach(text));
    expect(draft.scope).toEqual({ kind: 'agent', agentId: 'agent-atlas' });
    expect(draft.authorAgentId).toBeUndefined();
  });

  it.each([
    'Remember: Saad is allergic to nuts',
    "remember that Priya's daughter starts school in May",
    "Remember: Omar's mobile number is on the team sheet",
    'Remember: Lena prefers tea to coffee',
  ])('keeps "%s", a named person’s own details, in the agent’s own memory', (text) => {
    const draft = draftOf(teach(text));
    expect(draft.scope).toEqual({ kind: 'agent', agentId: 'agent-atlas' });
    expect(draft.authorAgentId).toBeUndefined();
  });

  it.each([
    'Sam is off sick',
    'Sam has cancer',
    "Sam's partner is Alex",
    'Sam takes insulin',
    'Sam is on maternity leave',
    "Sam's number is 07700 900123",
    'she is back from leave on Monday',
    'his car is the blue one in bay 4',
  ])('keeps "%s", about a named person or he/she, in the agent’s own memory', (fact) => {
    expect(isProjectFact(fact)).toBe(false);
    expect(draftOf(teach(`Remember: ${fact}`)).scope).toEqual({
      kind: 'agent',
      agentId: 'agent-atlas',
    });
  });

  it.each([
    "The client's invoices are due on the 30th",
    'Prices are shown in GBP',
    'Invoices go out on the 1st',
    'Q3 pages use the blue theme',
  ])('still shares "%s", a fact about the work', (fact) => {
    expect(isProjectFact(fact)).toBe(true);
  });

  it('still shares a plain fact about the work', () => {
    expect(draftOf(teach("Remember: the client's invoices are due on the 30th")).scope).toEqual({
      kind: 'project',
      projectId: 'project-q3',
    });
  });

  it('keeps every fact agent-scoped in a run with no project', () => {
    const draft = draftOf(teach("Remember: the client's currency is GBP", { projectId: null }));
    expect(draft.scope).toEqual({ kind: 'agent', agentId: 'agent-atlas' });
    expect(draft.authorAgentId).toBeUndefined();
  });

  it('a shared fact from a colleague’s words keeps its provenance', () => {
    const draft = draftOf(
      teach("Remember: the client's currency is GBP", { provenanceKind: 'external' })
    );
    expect(draft.scope.kind).toBe('project');
    expect(draft.provenanceKind).toBe('external');
  });

  it('classifies on content alone', () => {
    expect(isProjectFact('the price list is in the Q3 folder')).toBe(true);
    expect(isProjectFact('our invoices go out on the 1st')).toBe(true);
    expect(isProjectFact('I like my coffee black')).toBe(false);
    expect(isProjectFact('call me Sam')).toBe(false);
  });
});
