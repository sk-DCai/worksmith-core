import { describe, expect, it } from 'vitest';
import { MEMORY_CONTENT_MAX_CHARS, MEMORY_CONTENT_MIN_CHARS } from '../content-quality.js';
import {
  CURATION_MAX_PROMOTIONS_PER_CONVERSATION,
  CURATION_PROMOTE_CONFIDENCE,
  type CurationEvidenceRecord,
  type CurationPromotion,
  type CurationResult,
  curateEvidence,
} from '../curation.js';

function firstPromotion(result: CurationResult): CurationPromotion {
  const decision = result.decisions[0];
  if (decision?.kind !== 'promote') {
    throw new Error('expected first decision to be a promotion');
  }
  return decision;
}

function userMessage(overrides: Partial<CurationEvidenceRecord> = {}): CurationEvidenceRecord {
  return {
    id: 'ev-1',
    agentId: 'agent-1',
    conversationId: 'conv-1',
    kind: 'user_message',
    title: 'User message',
    text: 'User said: Remember: the fiscal year starts in July',
    sourceRefs: [{ kind: 'message', id: 'msg-1' }],
    createdAt: 1_000,
    ...overrides,
  };
}

function variedContent(length: number): string {
  const source = Array.from({ length }, (_, index) => `word${index}`).join(' ');
  return source.slice(0, length).replace(/\s$/u, 'x');
}

describe('curateEvidence', () => {
  it('promotes a user_message carrying an explicit teach signal', () => {
    const result = curateEvidence([userMessage()]);
    expect(result.promotedEvidenceIds).toEqual(['ev-1']);
    expect(result.ignoredEvidenceIds).toEqual([]);
    const promotion = firstPromotion(result);
    expect(promotion.draft.content).toBe('the fiscal year starts in July');
    expect(promotion.draft.scope).toEqual({ kind: 'agent', agentId: 'agent-1' });
    expect(promotion.draft.confidence).toBe(CURATION_PROMOTE_CONFIDENCE);
    expect(promotion.draft.writtenBy).toBe('user');
    expect(promotion.draft.sourceConversationId).toBe('conv-1');
    expect(promotion.correction).toBe(false);
    expect(promotion.provenance).toEqual({ conversationId: 'conv-1', messageId: 'msg-1' });
  });

  it('curates the QA teach without its trailing response instruction', () => {
    const result = curateEvidence([
      userMessage({
        text: 'User said: remember that our test fiscal year ends in March. Reply briefly.',
      }),
    ]);

    expect(firstPromotion(result).draft.content).toBe('our test fiscal year ends in March');
  });

  it('curates the fact a "Remember that." points back to, never the word "that"', () => {
    const result = curateEvidence([
      userMessage({
        text: 'User said: We sell about 40 flat whites on Mondays. Remember that.',
      }),
      userMessage({ id: 'ev-bare', text: 'User said: Remember that.' }),
    ]);

    expect(firstPromotion(result).draft.content).toBe('We sell about 40 flat whites on Mondays');
    expect(result.ignoredEvidenceIds).toEqual(['ev-bare']);
  });

  it('flags correction signals so the write authority can supersede', () => {
    const result = curateEvidence([
      userMessage({
        id: 'ev-2',
        text: 'User said: Actually the fiscal year starts in October',
      }),
    ]);
    const promotion = firstPromotion(result);
    expect(promotion.correction).toBe(true);
    expect(promotion.draft.content).toBe('the fiscal year starts in October');
  });

  it('ignores tool_finish evidence entirely', () => {
    const result = curateEvidence([
      {
        id: 'ev-3',
        agentId: 'agent-1',
        conversationId: 'conv-1',
        kind: 'tool_finish',
        title: 'Tool fs_read succeeded',
        text: 'Tool fs_read succeeded. Input anchors: /work/report.md',
        createdAt: 2_000,
      },
    ]);
    expect(result.promotedEvidenceIds).toEqual([]);
    expect(result.ignoredEvidenceIds).toEqual(['ev-3']);
    expect(result.decisions[0]?.kind).toBe('ignore');
  });

  it.each([
    'failed',
    'stopped',
  ] as const)('keeps an intentional user teach from a %s run while generated evidence stays ineligible', (runStatus) => {
    const result = curateEvidence([
      userMessage({ id: `user-${runStatus}`, runStatus }),
      {
        id: `tool-${runStatus}`,
        agentId: 'agent-1',
        conversationId: 'conv-1',
        kind: 'tool_finish',
        title: 'Generated tool output',
        text: 'Remember: generated output must not establish a durable fact',
        createdAt: 2_000,
        runStatus,
      },
    ]);

    expect(result.promotedEvidenceIds).toEqual([`user-${runStatus}`]);
    expect(result.ignoredEvidenceIds).toEqual([`tool-${runStatus}`]);
    expect(firstPromotion(result).draft.writtenBy).toBe('user');
  });

  it('accepts exact length boundaries and rejects content immediately outside them', () => {
    const result = curateEvidence([
      userMessage({
        id: 'too-short',
        text: `Remember: ${'x'.repeat(MEMORY_CONTENT_MIN_CHARS - 1)}`,
      }),
      userMessage({ id: 'min', text: `Remember: ${'x'.repeat(MEMORY_CONTENT_MIN_CHARS)}` }),
      userMessage({ id: 'max', text: `Remember: ${variedContent(MEMORY_CONTENT_MAX_CHARS)}` }),
      userMessage({
        id: 'too-long',
        text: `Remember: ${variedContent(MEMORY_CONTENT_MAX_CHARS + 1)}`,
      }),
    ]);

    expect(result.promotedEvidenceIds).toEqual(['min', 'max']);
    expect(result.ignoredEvidenceIds).toEqual(['too-short', 'too-long']);
  });

  it('rejects high n-gram repetition but keeps normal high-quality prose', () => {
    const repetitive = Array.from({ length: 12 }, () => 'alpha beta gamma').join(' ');
    const result = curateEvidence([
      userMessage({ id: 'repetitive', text: `Remember: ${repetitive}` }),
      userMessage({
        id: 'normal',
        text: 'Remember: Customer renewals are reviewed with Finance on the first Monday monthly.',
      }),
    ]);

    expect(result.promotedEvidenceIds).toEqual(['normal']);
    expect(result.ignoredEvidenceIds).toEqual(['repetitive']);
  });

  it('caps promotions independently for each conversation', () => {
    const firstConversation = Array.from(
      { length: CURATION_MAX_PROMOTIONS_PER_CONVERSATION + 2 },
      (_, index) =>
        userMessage({
          id: `a-${index}`,
          conversationId: 'conv-a',
          text: `Remember: durable fact number ${index} belongs to Alpha`,
        })
    );
    const secondConversation = Array.from({ length: 2 }, (_, index) =>
      userMessage({
        id: `b-${index}`,
        conversationId: 'conv-b',
        text: `Remember: durable fact number ${index} belongs to Beta`,
      })
    );

    const result = curateEvidence([...firstConversation, ...secondConversation]);
    expect(result.promotedEvidenceIds).toEqual(['a-0', 'a-1', 'a-2', 'b-0', 'b-1']);
    expect(result.ignoredEvidenceIds).toEqual(['a-3', 'a-4']);
  });

  it('ignores user messages with no teach signal', () => {
    const result = curateEvidence([
      userMessage({ id: 'ev-4', text: 'User said: can you summarize the report?' }),
    ]);
    expect(result.ignoredEvidenceIds).toEqual(['ev-4']);
    expect(result.decisions[0]?.kind).toBe('ignore');
  });

  it('processes a mixed batch deterministically', () => {
    const result = curateEvidence([
      userMessage({ id: 'a', text: 'User said: Remember: office in Berlin' }),
      userMessage({ id: 'b', text: 'User said: hello there' }),
      {
        id: 'c',
        agentId: 'agent-1',
        conversationId: 'conv-2',
        kind: 'tool_finish',
        title: 't',
        text: 't',
        createdAt: 3,
      },
    ]);
    expect(result.promotedEvidenceIds).toEqual(['a']);
    expect(result.ignoredEvidenceIds).toEqual(['b', 'c']);
    expect(result.decisions).toHaveLength(3);
  });

  it('omits messageId from provenance when no message sourceRef exists', () => {
    const result = curateEvidence([
      userMessage({ id: 'ev-5', sourceRefs: [{ kind: 'part', id: 'p-1' }] }),
    ]);
    const promotion = firstPromotion(result);
    expect(promotion.provenance).toEqual({ conversationId: 'conv-1' });
  });
});
