// L7-5: the quiet line an agent's own profile change leaves in its conversation.
import { describe, expect, it } from 'vitest';
import {
  agentConfiguredBody,
  readTranscriptAgentConfigured,
  TRANSCRIPT_AGENT_CONFIGURED_PART_TYPE,
  transcriptAppendKey,
} from '../src/index.js';

describe('the agent-configured notice', () => {
  it('names a rename, and the other fields plainly', () => {
    expect(agentConfiguredBody({ name: 'Atlas' }).text).toBe('Renamed to Atlas');
    expect(agentConfiguredBody({ name: 'Atlas', description: 'Keeps the books' }).text).toBe(
      'Renamed to Atlas, and updated its description'
    );
    expect(agentConfiguredBody({ description: 'x', instructions: 'y' }).text).toBe(
      'Updated its description and instructions'
    );
  });

  it('never echoes the instructions or description into the line', () => {
    const body = agentConfiguredBody({ description: 'secret words', instructions: 'more words' });
    expect(JSON.stringify(body)).not.toContain('secret words');
    expect(JSON.stringify(body)).not.toContain('more words');
  });

  it('reads back only its own exact one-part body', () => {
    const body = agentConfiguredBody({ name: 'Atlas', instructions: 'Be brief.' });
    expect(readTranscriptAgentConfigured(body)).toEqual({
      type: TRANSCRIPT_AGENT_CONFIGURED_PART_TYPE,
      changed: ['name', 'instructions'],
      name: 'Atlas',
    });
    expect(readTranscriptAgentConfigured({ ...body, text: 'Renamed to Someone Else' })).toBeNull();
    expect(readTranscriptAgentConfigured({ v: 1, parts: [{ type: 'model-remap' }] })).toBeNull();
  });

  it('is keyed by the call, so a replay collapses onto one row', () => {
    expect(transcriptAppendKey.agentConfigured({ runId: 'run-1', toolCallId: 'call-1' })).toBe(
      'agent-config:run-1:call-1'
    );
  });
});
