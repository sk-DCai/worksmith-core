// The checkpoint tool fingerprint must be a function of the tool's DEFINITION,
// never of schema-object identity or internal state. Live regression: a zod
// schema mutates on first parse (lazy caches), so the structural walk hashed
// the SAME fs.write definition differently before and after the SDK validated
// a call with it — and the approved-resume was refused as a tool-definition
// change ('validation') before any dispatch.
import { tool } from 'ai';
import { describe, expect, it, vi } from 'vitest';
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

  // Live regression (B7 triage, 2026-08-13): the four Electron gate verticals
  // that resume a run after the utility restarts (w3/w5/w7) all failed with a
  // silent `validation` refusal. Cause: zod v3 hangs an `errorMap` FUNCTION off
  // every `.optional()` wrapper's `_def`, the opacity probe read that function
  // as runtime validation JSON Schema cannot express, and the fail-closed
  // fallback minted a PROCESS-UNIQUE identity for `fs.search`,
  // `fs.write_sheet` and `shell.run`. Rebuilding the identical toolset — which
  // every resume does — therefore produced a different `toolDefinitionHash`,
  // and the run failed before any dispatch with no file and no footprint.
  it('hashes rebuilt schemas with optional fields identically (the resume path)', async () => {
    const build = () => ({
      'fs.search': tool({
        description: 'Search inside a granted folder.',
        inputSchema: z
          .object({
            path: z.string().min(1).max(4096),
            containsText: z.string().min(1).max(500).optional(),
            caseSensitive: z.boolean().optional(),
          })
          .strict(),
        execute: async () => ({ ok: true, matches: [] }),
      }),
    });

    expect(await fingerprintTools(build())).toBe(await fingerprintTools(build()));
  });

  // The same invariant under the condition that actually broke it: the utility
  // process died and came back, so the fingerprint module itself is fresh. A
  // per-process nonce leaking into the hash is invisible in a single process
  // where the schema objects are module-level constants; a fresh module
  // registry reproduces the restart exactly.
  it('hashes the same toolset identically across a restarted fingerprint module', async () => {
    const build = () => ({
      'shell.run': tool({
        description: 'Run one program inside a granted folder.',
        inputSchema: z
          .object({
            path: z.string().min(1).max(4096),
            command: z.string().min(1).max(4096),
            args: z.array(z.string().min(1).max(4096)).max(64).optional(),
          })
          .strict(),
        execute: async () => ({ ok: true, exitCode: 0 }),
      }),
    });

    vi.resetModules();
    const beforeRestart = await import('../turn-checkpoint.js');
    const before = await beforeRestart.fingerprintTools(build());
    vi.resetModules();
    const afterRestart = await import('../turn-checkpoint.js');
    const after = await afterRestart.fingerprintTools(build());

    expect(after).toBe(before);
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
