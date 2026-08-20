import { leastTrustedProvenance } from '@worksmith/protocol';
import { describe, expect, it } from 'vitest';

import {
  type CurationEvidenceRecord,
  consolidatedProvenance,
  curateEvidence,
} from '../curation.js';
import { projectToolFinishEvidence, projectUserMessageEvidence } from '../evidence-capture.js';
import { classifyToolEvidenceProvenance } from '../provenance.js';

const NOW = 1_700_000_000_000;

function record(overrides: Partial<CurationEvidenceRecord> = {}): CurationEvidenceRecord {
  return {
    id: 'e-1',
    agentId: 'agent-1',
    conversationId: 'conv-1',
    kind: 'user_message',
    title: 'User message',
    text: 'User said: Remember: our test fiscal year ends in March each year.',
    createdAt: NOW,
    ...overrides,
  };
}

function toolEvent(toolName: string) {
  return {
    toolCall: { toolCallId: 'call-1', toolName, input: { path: '/tmp/report.md' } },
    success: true,
    output: {},
  };
}

describe('classifyToolEvidenceProvenance', () => {
  it('calls bytes authored outside this workspace external', () => {
    for (const toolName of [
      'web.fetch',
      'execute_capability',
      'search_capabilities',
      'message_agent',
      'COMPOSIO_MULTI_EXECUTE_TOOL',
    ]) {
      expect(classifyToolEvidenceProvenance({ toolName }), toolName).toBe('external');
    }
  });

  it('calls the agent reading local material derived', () => {
    for (const toolName of ['fs.read', 'fs.list', 'shell.run', 'read', 'grep']) {
      expect(classifyToolEvidenceProvenance({ toolName }), toolName).toBe('derived');
    }
  });

  it('takes any single external signal over the tool name, because signals are evidence not votes', () => {
    // A tool the name list has never heard of that nonetheless reported a
    // connected app or a third-party record id is reaching outside; the safe
    // direction on a disagreement is the less-trusted one.
    expect(classifyToolEvidenceProvenance({ toolName: 'mystery', apps: ['gmail'] })).toBe(
      'external'
    );
    expect(classifyToolEvidenceProvenance({ toolName: 'mystery', externalIds: ['issue-42'] })).toBe(
      'external'
    );
    expect(
      classifyToolEvidenceProvenance({ toolName: 'mystery', summaryKind: 'saas_object' })
    ).toBe('external');
  });
});

describe('evidence capture stamps provenance at the source', () => {
  it('stamps the user turn taught', () => {
    const evidence = projectUserMessageEvidence({
      agentId: 'agent-1',
      conversationId: 'conv-1',
      messageId: 'm-1',
      prompt: 'Remember: our test fiscal year ends in March.',
      hasAttachments: false,
      createdAt: NOW,
    });
    expect(evidence.provenance).toBe('taught');
  });

  it('stamps a local tool finish derived and a fetched one external', () => {
    const base = {
      agentId: 'agent-1',
      conversationId: 'conv-1',
      agentRunId: 'run-1',
      createdAt: NOW,
    };
    expect(projectToolFinishEvidence({ ...base, event: toolEvent('fs.read') })?.provenance).toBe(
      'derived'
    );
    expect(projectToolFinishEvidence({ ...base, event: toolEvent('web.fetch') })?.provenance).toBe(
      'external'
    );
  });
});

describe('monotonic provenance (second review §6.10)', () => {
  it('consolidating a taught and an external contributor yields external', () => {
    expect(
      consolidatedProvenance([
        record({ id: 'e-taught', provenanceKind: 'taught' }),
        record({ id: 'e-external', provenanceKind: 'external' }),
      ])
    ).toBe('external');
  });

  it('never launders upward, in any contributor order', () => {
    expect(leastTrustedProvenance(['external', 'taught'])).toBe('external');
    expect(leastTrustedProvenance(['taught', 'derived'])).toBe('derived');
    expect(leastTrustedProvenance(['taught', 'taught'])).toBe('taught');
    // Something summarised out of nothing is not a claim to trust.
    expect(leastTrustedProvenance([])).toBe('external');
  });

  it('treats an unstamped contributor as derived — the fail-closed backfill value', () => {
    expect(consolidatedProvenance([record({ provenanceKind: undefined })])).toBe('derived');
  });

  it('carries the evidence origin onto the promoted draft rather than trusting writtenBy', () => {
    const external = curateEvidence([record({ provenanceKind: 'external' })]);
    const promotion = external.decisions.find((decision) => decision.kind === 'promote');
    expect(promotion).toBeDefined();
    // `writtenBy: 'user'` records that curation is transporting the user's
    // intent; provenance records whose BYTES these are, and the fence follows
    // the bytes.
    expect(promotion?.kind === 'promote' && promotion.draft.writtenBy).toBe('user');
    expect(promotion?.kind === 'promote' && promotion.draft.provenanceKind).toBe('external');

    const taught = curateEvidence([record({ provenanceKind: 'taught' })]);
    const taughtPromotion = taught.decisions.find((decision) => decision.kind === 'promote');
    expect(taughtPromotion?.kind === 'promote' && taughtPromotion.draft.provenanceKind).toBe(
      'taught'
    );
  });
});
