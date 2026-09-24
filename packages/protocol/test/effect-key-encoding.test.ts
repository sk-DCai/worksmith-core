import { describe, expect, it } from 'vitest';
import {
  effectKinds,
  encodeEffectKeyTuple,
  requireEffectToolIdentity,
} from '../src/jobs/effect-key-encoding.js';

const golden = {
  jobId: 'job-雪',
  checkpointKey: 'checkpoint-🌿',
  toolIdentity: 'publication:code.publish:é',
  normalizedTarget: '/granted/résumé-雪.txt',
  inputHash: '3c139c1faed720a1deab2bd60a124b7f3e9a1b4fdf3afaf958daf32c265b842b',
};

describe('effect key framing', () => {
  it('pins UTF-8 byte lengths and the versioned Unicode tuple literally', () => {
    expect(encodeEffectKeyTuple(golden)).toBe(
      'effect:v1:7:job-雪15:checkpoint-🌿27:publication:code.publish:é25:/granted/résumé-雪.txt64:3c139c1faed720a1deab2bd60a124b7f3e9a1b4fdf3afaf958daf32c265b842b'
    );
  });
  it('rejects unknown, empty and mismatched exact kind prefixes', () => {
    for (const toolIdentity of ['publish:x', 'publication-extra:x', 'publication', 'publication:'])
      expect(() => encodeEffectKeyTuple({ ...golden, toolIdentity })).toThrow();
    expect(() => requireEffectToolIdentity('publication:x', 'message')).toThrow();
    expect(() => requireEffectToolIdentity('publication:x', 'publication')).not.toThrow();
  });
  it('accepts exactly the single typed kind list as tool prefixes', () => {
    expect(effectKinds).toEqual([
      'file-write',
      'code-execution',
      'publication',
      'app-call',
      'message',
    ]);
    for (const kind of effectKinds)
      expect(() => requireEffectToolIdentity(`${kind}:tool`, kind)).not.toThrow();
  });
  it('rejects malformed or oversized components before hashing', () => {
    for (const normalizedTarget of ['', '\ud800', 'a\u0000b', 'x'.repeat(8193)])
      expect(() => encodeEffectKeyTuple({ ...golden, normalizedTarget })).toThrow();
    expect(() => encodeEffectKeyTuple({ ...golden, jobId: 'x'.repeat(513) })).toThrow();
    expect(() => encodeEffectKeyTuple({ ...golden, inputHash: 'A'.repeat(64) })).toThrow();
  });
});
