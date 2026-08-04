// The checkpoint tool fingerprint must be a function of the tool's DEFINITION,
// never of schema-object identity or internal state. Live regression: a zod
// schema mutates on first parse (lazy caches), so the structural walk hashed
// the SAME fs.write definition differently before and after the SDK validated
// a call with it — and the approved-resume was refused as a tool-definition
// change ('validation') before any dispatch.
import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { fingerprintTools } from '../turn-checkpoint.js';

function buildWriteTool(overrides: { readonly maxPath?: number } = {}) {
  const inputSchema = z
    .object({
      path: z
        .string()
        .min(1)
        .max(overrides.maxPath ?? 4096),
      contents: z.string(),
    })
    .strict();
  return {
    'fs.write': tool({
      description: 'Save a file inside a granted folder. Provide an absolute path.',
      inputSchema,
      execute: async () => ({ ok: true, marker: 'write' }),
    }),
  };
}

describe('fingerprintTools', () => {
  it('hashes the same definition identically before and after the schema is used', async () => {
    const tools = buildWriteTool();
    const before = await fingerprintTools(tools);
    // The SDK validates every incoming tool call against inputSchema; the first
    // parse populates zod's lazy internal caches on the schema OBJECT.
    const schema = (tools['fs.write'] as { inputSchema: z.ZodTypeAny }).inputSchema;
    schema.safeParse({ path: '/Users/tester/a.txt', contents: 'x' });
    const after = await fingerprintTools(tools);
    expect(after).toBe(before);
  });

  it('hashes fresh identical builds identically (resume rebuilds the toolset)', async () => {
    const first = await fingerprintTools(buildWriteTool());
    const used = buildWriteTool();
    (used['fs.write'] as { inputSchema: z.ZodTypeAny }).inputSchema.safeParse({
      path: '/Users/tester/a.txt',
      contents: 'x',
    });
    const second = await fingerprintTools(used);
    expect(second).toBe(first);
  });

  it('still refuses materially different definitions', async () => {
    const base = await fingerprintTools(buildWriteTool());
    const changedSchema = await fingerprintTools(buildWriteTool({ maxPath: 64 }));
    const changedExecute = await fingerprintTools({
      'fs.write': tool({
        description: 'Save a file inside a granted folder. Provide an absolute path.',
        inputSchema: z.object({ path: z.string().min(1).max(4096), contents: z.string() }).strict(),
        execute: async () => ({ ok: true, marker: 'entirely-different-effect' }),
      }),
    });
    expect(changedSchema).not.toBe(base);
    expect(changedExecute).not.toBe(base);
  });
});
