import { describe, expect, it } from 'vitest';

import {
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

describe('curateEvidence', () => {
  it('promotes a user_message carrying an explicit teach signal', () => {
    const result = curateEvidence([userMessage()]);
    expect(result.promotedEvidenceIds).toEqual(['ev-1']);
    expect(result.ignoredEvidenceIds).toEqual([]);
    const promotion = firstPromotion(result);
    expect(promotion.draft.content).toBe('the fiscal year starts in July');
    expect(promotion.draft.scope).toEqual({ kind: 'agent', agentId: 'agent-1' });
    expect(promotion.draft.confidence).toBe(CURATION_PROMOTE_CONFIDENCE);
    expect(promotion.draft.writtenBy).toBe('agent');
    expect(promotion.draft.sourceConversationId).toBe('conv-1');
    expect(promotion.correction).toBe(false);
    expect(promotion.provenance).toEqual({ conversationId: 'conv-1', messageId: 'msg-1' });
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
