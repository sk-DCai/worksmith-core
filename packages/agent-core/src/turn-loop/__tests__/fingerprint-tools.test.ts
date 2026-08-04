// The checkpoint tool fingerprint must be a function of the tool's DEFINITION,
// never of schema-object identity or internal state. Live regression: a zod
// schema mutates on first parse (lazy caches), so the structural walk hashed
// the SAME fs.write definition differently before and after the SDK validated
// a call with it — and the approved-resume was refused as a tool-definition
// change ('validation') before any dispatch.
import { tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { registerToolSchemaSemanticIdentity } from '../tool-definition-fingerprint.js';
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

  it('refuses materially different runtime refinements erased from JSON Schema', async () => {
    const positive = await fingerprintTools({
      refined: tool({
        inputSchema: z.object({ n: z.number().refine((value) => value > 0) }),
        execute: async () => ({ ok: true }),
      }),
    });
    const greaterThanTen = await fingerprintTools({
      refined: tool({
        inputSchema: z.object({ n: z.number().refine((value) => value > 10) }),
        execute: async () => ({ ok: true }),
      }),
    });

    // `asSchema(...).jsonSchema` is byte-identical for these schemas, but the
    // validator accepts different inputs. Resume must fail closed across that
    // semantic change instead of trusting the lossy provider-facing schema.
    expect(greaterThanTen).not.toBe(positive);
  });

  it('keeps rebuilt opaque validators stable only with an explicit semantic identity', async () => {
    const build = () => ({
      refined: tool({
        inputSchema: registerToolSchemaSemanticIdentity(
          z.object({ n: z.number().refine((value) => value > 0) }),
          'refined-positive-number:v1'
        ),
        execute: async () => ({ ok: true }),
      }),
    });

    expect(await fingerprintTools(build())).toBe(await fingerprintTools(build()));
  });
});
