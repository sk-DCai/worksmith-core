import { describe, expect, it } from 'vitest';
import { runFolderScopeSchema, startRunRequestSchema } from '../src/index.js';

/**
 * B3 — the per-run narrowing fields on the start-run request (agent-desk plan §1
 * invariants 4 and 5). The load-bearing property is BACK-COMPAT: absent means
 * "gate this run exactly as before", so the legacy `/` and `/task` routes keep
 * working with no change at all.
 */

const startRequest = {
  clientRequestId: 'start-1',
  taskId: 'task-1',
  projectId: null,
  inputMessageId: 'input-1',
  content: 'hello',
  provider: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', options: {} },
} as const;

describe('start-run per-run scope fields', () => {
  it('leaves both fields ABSENT when the caller sends none', () => {
    const parsed = startRunRequestSchema.parse(startRequest);

    // Not defaulted to a value: an absent field is the pre-B3 wire shape, and
    // admission distinguishes "asked for nothing" from "asked to inherit".
    expect('folderScope' in parsed).toBe(false);
    expect('approvalPosture' in parsed).toBe(false);
  });

  it('carries an inherit / none / subset folder scope', () => {
    for (const folderScope of [
      { mode: 'inherit' },
      { mode: 'none' },
      { mode: 'subset', paths: ['/Users/x/Documents/Worksmith'] },
    ] as const) {
      expect(startRunRequestSchema.parse({ ...startRequest, folderScope }).folderScope).toEqual(
        folderScope
      );
    }
  });

  it('refuses a folder scope that is not one of the three shapes', () => {
    for (const folderScope of [
      { mode: 'everything' },
      { mode: 'subset' },
      { mode: 'subset', paths: [] },
      { mode: 'subset', paths: [''] },
      { mode: 'none', paths: ['/tmp'] },
      { mode: 'subset', paths: ['/tmp'], extra: true },
      { mode: 'subset', paths: Array.from({ length: 65 }, (_, index) => `/tmp/${index}`) },
    ]) {
      expect(startRunRequestSchema.safeParse({ ...startRequest, folderScope }).success).toBe(false);
    }
  });

  it('carries only the three real postures as a per-run override', () => {
    for (const approvalPosture of [
      'ask-before-changes',
      'approve-in-granted',
      'full-access',
    ] as const) {
      expect(
        startRunRequestSchema.parse({ ...startRequest, approvalPosture }).approvalPosture
      ).toBe(approvalPosture);
    }
    for (const approvalPosture of ['ask-outside-grants', 'skip', '', null]) {
      expect(startRunRequestSchema.safeParse({ ...startRequest, approvalPosture }).success).toBe(
        false
      );
    }
  });

  it('still refuses trusted fields alongside a scope (no widening of the request)', () => {
    expect(
      startRunRequestSchema.safeParse({
        ...startRequest,
        folderScope: { mode: 'subset', paths: ['/tmp'] },
        keyReference: 'keychain:provider:secret',
      }).success
    ).toBe(false);
  });

  it('exposes the folder-scope schema on its own for the trusted side', () => {
    expect(runFolderScopeSchema.safeParse({ mode: 'inherit' }).success).toBe(true);
    expect(runFolderScopeSchema.safeParse({ mode: 'subset', paths: ['/a'] }).success).toBe(true);
    expect(runFolderScopeSchema.safeParse({ mode: 'subset', paths: 'a' }).success).toBe(false);
  });
});
