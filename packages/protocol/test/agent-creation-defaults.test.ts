import { describe, expect, it } from 'vitest';
import {
  agentCreationDefaults,
  randomAgentCreationDefaults,
} from '../src/entities/agent-creation-defaults.js';

describe('common creation policy with caller-owned identity data', () => {
  const choices = { glyphs: ['●', '☁'], colors: ['#1084fe', '#657184'] };

  it('uses the supplied identity and starts with ask-before-changes', () => {
    expect(agentCreationDefaults({ avatarGlyph: 'A', accentColor: '#1084fe' })).toEqual({
      avatarGlyph: 'A',
      accentColor: '#1084fe',
      approvalPosture: 'ask-before-changes',
    });
    const draws = [0, 0.999999];
    expect(randomAgentCreationDefaults(choices, () => draws.shift() ?? 0)).toEqual({
      avatarGlyph: '●',
      accentColor: '#657184',
      approvalPosture: 'ask-before-changes',
    });
  });

  it('refuses invalid or absent choices instead of inventing identity data', () => {
    expect(() => randomAgentCreationDefaults({ ...choices, glyphs: [] })).toThrow();
    expect(() => randomAgentCreationDefaults({ ...choices, colors: [] })).toThrow();
    expect(() => agentCreationDefaults({ avatarGlyph: '', accentColor: '#1084fe' })).toThrow();
    expect(() => agentCreationDefaults({ avatarGlyph: 'A', accentColor: 'blue' })).toThrow();
    for (const draw of [-1, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => randomAgentCreationDefaults(choices, () => draw)).toThrow();
    }
  });
});
