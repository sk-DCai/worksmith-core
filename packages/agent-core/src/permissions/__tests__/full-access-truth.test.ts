// L3-4 v1.5: the Full access sentence says only what the compiled rules do.
//
//   "Works without asking in folders you've shared as Read and edit, and on
//    the web. Deleting and sending still ask."
//
// "Read and edit" is the share's own label in the app (folder-access-label.ts,
// folder-access-cards.tsx). Each clause is checked through the real compiler and the
// production evaluator, against the state choosing Full access in the app
// creates: the agent's (or the chat's) POSTURE becomes `full-access`, and the
// workspace settings TIER stays `default` (no product path sets it; the run
// gate never passes one). The copy lives in @worksmith/ui's full-access-copy.ts.

import { describe, expect, it } from 'vitest';
import {
  type CapabilityToolDecisionRow,
  type CompileRulesetInput,
  compileRulesetForAgent,
  composioCapabilityTarget,
} from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';

const SHARED = '/Users/jo/Shop';
const SHARED_READ_ONLY = '/Users/jo/Reference';

/**
 * What connecting an app gives an agent today (apps-model DEFAULT_APP_GRANT:
 * read allow, write/send/delete ask), collapsed per tool as the store does.
 */
const DEFAULT_APP_DECISIONS: readonly CapabilityToolDecisionRow[] = [
  { toolSlug: 'GMAIL_FETCH_EMAILS', mode: 'allow' },
  { toolSlug: 'GMAIL_CREATE_EMAIL_DRAFT', mode: 'ask' },
  { toolSlug: 'GMAIL_SEND_EMAIL', mode: 'ask' },
  { toolSlug: 'GMAIL_DELETE_MESSAGE', mode: 'ask' },
];

/** The state the Full access choice creates. */
const chosenFullAccess: CompileRulesetInput = {
  agentId: 'assistant',
  posture: 'full-access',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [
    { id: 'grant-shop', path: SHARED, read: true, write: true },
    { id: 'grant-reference', path: SHARED_READ_ONLY, read: true, write: false },
  ],
  approvalGrants: [],
  hardlineWritePatterns: [],
  capabilityToolDecisions: DEFAULT_APP_DECISIONS,
};

const decide = (permission: string, target: string, input = chosenFullAccess) =>
  evaluatePermission({ permission, target }, compileRulesetForAgent(input)).effect;

const app = (slug: string) => composioCapabilityTarget(slug);

describe('Full access, as the app sets it: every clause of the copy is true', () => {
  it('"works without asking in folders you\'ve shared as Read and edit"', () => {
    for (const permission of ['fs.write', 'fs.edit', 'fs.overwrite'])
      expect(decide(permission, `${SHARED}/prices.html`), permission).toBe('allow');
  });

  it('asks before changing a folder shared Read only, and still reads it (CL-293)', () => {
    // The person's explicit read-only choice outranks the posture.
    for (const permission of ['fs.write', 'fs.edit', 'fs.overwrite'])
      expect(decide(permission, `${SHARED_READ_ONLY}/notes.md`), permission).toBe('ask');
    expect(decide('fs.read', `${SHARED_READ_ONLY}/notes.md`)).toBe('allow');
  });

  it('"and on the web"', () => {
    expect(decide('web.fetch', 'https://example.com/menu')).toBe('allow');
  });

  it('"sending still asks": a connected app\'s send, and the app.send key', () => {
    expect(decide('capability.execute', app('GMAIL_SEND_EMAIL'))).toBe('ask');
    expect(decide('app.send', 'conn.gmail-1')).toBe('ask');
  });

  it('"deleting still asks": a connected app\'s delete, app.delete and a routine delete', () => {
    expect(decide('capability.execute', app('GMAIL_DELETE_MESSAGE'))).toBe('ask');
    expect(decide('app.delete', 'conn.gmail-1')).toBe('ask');
    expect(decide('schedule.delete', '**')).toBe('ask');
  });

  it("claims nothing about connected apps: an app's own ask outranks Full access", () => {
    // Why the connected-apps clause was dropped (v1.4): the app's per-tool
    // decision is compiled after the posture, and the last matching rule wins.
    expect(decide('capability.execute', app('GMAIL_CREATE_EMAIL_DRAFT'))).toBe('ask');
    expect(decide('capability.execute', app('GMAIL_FETCH_EMAILS'))).toBe('allow');
  });

  it('is what the posture does: the default posture asks for the same writes and fetches', () => {
    const asking = { ...chosenFullAccess, posture: 'ask-before-changes' } as const;
    expect(decide('fs.write', `${SHARED}/prices.html`, asking)).toBe('ask');
    expect(decide('web.fetch', 'https://example.com/menu', asking)).toBe('ask');
  });
});

describe('Full access and routines (the v1.1 schedule matrix)', () => {
  it.each([
    ['schedule.create', 'allow', 'ask'],
    ['schedule.update', 'allow', 'ask'],
    ['schedule.set_enabled', 'allow', 'ask'],
    ['schedule.delete', 'ask', 'ask'],
    ['schedule.list', 'allow', 'allow'],
  ] as const)('%s: %s under Full access, %s otherwise', (permission, full, otherwise) => {
    expect(decide(permission, '**')).toBe(full);
    expect(decide(permission, '**', { ...chosenFullAccess, posture: 'ask-before-changes' })).toBe(
      otherwise
    );
    expect(decide(permission, '**', { ...chosenFullAccess, posture: 'approve-in-granted' })).toBe(
      otherwise
    );
  });
});
