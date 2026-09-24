import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { getGatedToolMetadata } from '../tool-metadata.js';
import { CodeOutcomeUnknownError, type CodeToolPort } from './code-port.js';
import { buildCodeTools, codeRunInputSchema } from './code-tools.js';

function fixture() {
  const port: CodeToolPort = {
    run: vi.fn(async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      fullOutputPath: '/scratch/output.log',
      filesChanged: [],
      stopped: false,
    })),
    publish: vi.fn(async () => {
      throw new Error('Private exception must stay private');
    }),
  };
  return { port, maximumSeconds: 600, posture: () => 'full-access' };
}
function execute(tools: ToolSet, name: string, input: unknown) {
  const fn = tools[name]?.execute;
  if (!fn) throw new Error('Missing tool');
  return fn(input, { toolCallId: 'trusted-call', messages: [], context: undefined });
}

describe('code tools stay off until the escape-test flag', () => {
  it('registers nothing by default, without a port, or outside Full access', () => {
    const context = fixture();
    expect(buildCodeTools(context)).toEqual({});
    expect(
      buildCodeTools({ maximumSeconds: 600, posture: context.posture, enabledForL3_5Tests: true })
    ).toEqual({});
    expect(
      buildCodeTools({ ...context, posture: () => 'ask-before-changes', enabledForL3_5Tests: true })
    ).toEqual({});
  });
  it('carries distinct high-risk metadata and rechecks posture at dispatch', async () => {
    const context = fixture();
    let posture = 'full-access';
    const tools = buildCodeTools({ ...context, posture: () => posture, enabledForL3_5Tests: true });
    for (const name of ['code.run', 'code.publish'])
      expect(getGatedToolMetadata(tools[name])).toMatchObject({
        permissionKey: name,
        riskProfile: 'high',
      });
    posture = 'ask-before-changes';
    await expect(
      execute(tools, 'code.run', { language: 'python', script: 'print(1)' })
    ).resolves.toMatchObject({ ok: false });
    expect(context.port.run).not.toHaveBeenCalled();
  });
  it.each([
    'intentId',
    'expectedFence',
    'completionId',
    'jobId',
    'authority',
  ])('rejects model-supplied %s even on direct execution', async (field) => {
    const context = fixture();
    const tools = buildCodeTools({ ...context, enabledForL3_5Tests: true });
    await expect(
      execute(tools, 'code.publish', {
        path: 'book.xlsx',
        target: '/granted/book.xlsx',
        [field]: 'forged',
      })
    ).resolves.toMatchObject({ ok: false });
    expect(context.port.publish).not.toHaveBeenCalled();
    await expect(
      execute(tools, 'code.run', { language: 'node', script: '1', [field]: 'forged' })
    ).resolves.toMatchObject({ ok: false });
    expect(context.port.run).not.toHaveBeenCalled();
  });
  it('requires exactly one script source and bounds paths, args and timeout', () => {
    const schema = codeRunInputSchema(600);
    for (const input of [
      { language: 'python' },
      { language: 'python', script: '1', path: 'a.py' },
      { language: 'python', path: '../escape.py' },
      { language: 'python', path: '/grant/a.py' },
      { language: 'python', script: '1', timeoutSeconds: 601 },
      { language: 'python', script: '1', args: ['a\0b'] },
    ])
      expect(schema.safeParse(input).success).toBe(false);
    expect(
      schema.safeParse({ language: 'node', path: 'scripts/build.js', timeoutSeconds: 600 }).success
    ).toBe(true);
  });
  it('does not expose raw adapter errors or claim publication success', async () => {
    const context = fixture();
    const tools = buildCodeTools({ ...context, enabledForL3_5Tests: true });
    const result = await execute(tools, 'code.publish', {
      path: 'book.xlsx',
      target: '/granted/book.xlsx',
    });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('Private exception');
  });
  it('surfaces trusted uncertainty separately from a refused request', async () => {
    const context = fixture();
    vi.mocked(context.port.publish).mockRejectedValueOnce(new CodeOutcomeUnknownError());
    const tools = buildCodeTools({ ...context, enabledForL3_5Tests: true });
    await expect(
      execute(tools, 'code.publish', { path: 'book.xlsx', target: '/granted/book.xlsx' })
    ).resolves.toMatchObject({ ok: false, reason: 'outcome_unknown' });
  });
});
