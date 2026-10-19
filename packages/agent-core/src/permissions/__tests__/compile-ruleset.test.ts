// Compiler tests (w3-design.md §F) — the compiler is the TRUST BOUNDARY of the
// permission system (§H7), so the over-grant regressions here are MANDATORY:
// a block can never yield allow, and a folder grant can never escape its folder.

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type AgentKeyRow,
  type CompileRulesetInput,
  compileRulesetForAgent,
  grantSubtreePattern,
} from '../compile-ruleset.js';
import { evaluatePermission } from '../evaluate-permission.js';
import { matchesPattern } from '../wildcard-matcher.js';

// The durable primary keys the product rows carry. They are the values a verdict
// must report (plan §7 W0b item 7), so they are named rather than inlined —
// an assertion that a rule id equals a literal spelled twice proves nothing.
const DESIGN_GRANT_ID = 'folder-grant-design';
const NOTES_GRANT_ID = 'folder-grant-notes';
const WRITE_GRANT_ID = 'approval-grant-write';
const OVERWRITE_GRANT_ID = 'approval-grant-overwrite';

const baseInput = (overrides: Partial<CompileRulesetInput> = {}): CompileRulesetInput => ({
  agentId: 'assistant',
  posture: 'ask-before-changes',
  permissionTier: 'default',
  agentKeys: [],
  folderGrants: [],
  approvalGrants: [],
  hardlineWritePatterns: [],
  ...overrides,
});

const agentKey = (overrides: Partial<AgentKeyRow> = {}): AgentKeyRow => ({
  id: 'agent-key-1',
  connectionId: 'connection-1',
  readCapability: 'allow',
  writeCapability: 'ask',
  sendCapability: 'ask',
  deleteCapability: 'block',
  readOnlyMode: false,
  ...overrides,
});

const layerOf = (ruleset: ReturnType<typeof compileRulesetForAgent>, layer: string) =>
  ruleset.layers.find((entry) => entry.layer === layer);

describe('grantSubtreePattern', () => {
  it("appends the slash-anchored '/**' so a grant covers its subtree only", () => {
    expect(grantSubtreePattern('/Users/jo/Design')).toBe('/Users/jo/Design/**');
    expect(grantSubtreePattern('/Users/jo/Design/')).toBe('/Users/jo/Design/**');
  });

  it('over-grant regression: ~/Design can never match ~/DesignEvil', () => {
    const pattern = grantSubtreePattern('/Users/jo/Design');
    expect(matchesPattern(pattern, '/Users/jo/Design/spring/hero.md')).toBe(true);
    expect(matchesPattern(pattern, '/Users/jo/DesignEvil/hero.md')).toBe(false);
    expect(matchesPattern(pattern, '/Users/jo/DesignEvil')).toBe(false);
    expect(matchesPattern(pattern, '/Users/jo/Design')).toBe(false);
  });
});

describe('compileRulesetForAgent', () => {
  it('locks the compiled ruleset bytes including music and local editing permissions', () => {
    const baseline = baseInput({ agentId: 'byte-lock' });
    const cases = [
      {
        name: 'default / ask-before-changes',
        input: baseline,
        byteLength: 3375,
        sha256: 'b36e88bdc873af7329a23111bc89c01e8093cb20ba1c04ff36f6c0f7327842d8',
      },
      {
        name: 'auto-review / approve-in-granted',
        input: baseInput({
          agentId: 'byte-lock',
          posture: 'approve-in-granted',
          permissionTier: 'auto-review',
          folderGrants: [{ id: 'folder-auto', path: '/sample/auto', read: true, write: true }],
        }),
        byteLength: 3494,
        sha256: '8820b2bbe61411f954d9798c46e8f4b758300e40f240e0d468b2474340ac96d2',
      },
      {
        name: 'full-access / full-access',
        input: baseInput({
          agentId: 'byte-lock',
          posture: 'full-access',
          permissionTier: 'full-access',
          agentKeys: [
            {
              id: 'key-1',
              connectionId: 'connected-1',
              readCapability: 'allow',
              writeCapability: 'ask',
              sendCapability: 'block',
              deleteCapability: 'block',
              readOnlyMode: false,
            },
          ],
          folderGrants: [{ id: 'folder-1', path: '/sample/work', read: true, write: true }],
          approvalGrants: [
            { id: 'grant-1', permissionKey: 'file_read', pattern: '/sample/**', expiresAt: null },
            {
              id: 'grant-expired',
              permissionKey: 'file_write',
              pattern: '/sample/**',
              expiresAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          capabilityToolDecisions: [{ toolSlug: 'SAMPLE_SEND', mode: 'deny' }],
          hardlineWritePatterns: ['/sample/private/**'],
        }),
        byteLength: 7784,
        sha256: 'e36cebe5ef8ca9da827efd47afb7a905339f5b8dd94e247ae3c266d20ea91655',
      },
    ];

    expect(
      cases.map(({ name, input }) => {
        const bytes = Buffer.from(JSON.stringify(compileRulesetForAgent(input)), 'utf8');
        return {
          name,
          byteLength: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      })
    ).toEqual(cases.map(({ name, byteLength, sha256 }) => ({ name, byteLength, sha256 })));
  });

  it('emits the enforced layer order with built-in defaults (fs.read allow, doom_loop ask)', () => {
    const ruleset = compileRulesetForAgent(baseInput());
    expect(ruleset.layers.map((layer) => layer.layer)).toEqual([
      'defaults',
      'posture',
      'card',
      'session',
    ]);
    expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
      expect.arrayContaining([
        {
          id: 'builtin:defaults:fs.read',
          permission: 'fs.read',
          pattern: '**',
          action: 'allow',
        },
        {
          id: 'builtin:defaults:doom_loop',
          permission: 'doom_loop',
          pattern: '**',
          action: 'ask',
        },
        {
          id: 'builtin:defaults:runtime.delegate',
          permission: 'runtime.delegate',
          pattern: '**',
          action: 'ask',
        },
      ])
    );
  });

  it('posture ask-before-changes makes every write ask, INSIDE a granted folder too', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        folderGrants: [{ id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true }],
      })
    );
    // The card layer runs after posture and last match wins, so a writable
    // grant used to re-allow `fs.write` here and CREATING a file raised no card
    // — while editing one still did, because an existing target reclassifies to
    // `fs.overwrite`. The strictest posture was therefore weaker than its own
    // copy ("Every file change asks first") in the one direction nobody tests
    // (drive 2026-08-14, D-12). Under this posture the grant admits reads and a
    // write asks, wherever it lands.
    const decision = evaluatePermission(
      { permission: 'fs.write', target: '/Users/jo/Design/hero.md' },
      ruleset
    );
    expect(decision.effect).toBe('ask');
    const outside = evaluatePermission(
      { permission: 'fs.write', target: '/Users/jo/Elsewhere/hero.md' },
      ruleset
    );
    expect(outside.effect).toBe('ask');
    // Editing inside the grant asks as well — the two now agree.
    expect(
      evaluatePermission({ permission: 'fs.edit', target: '/Users/jo/Design/hero.md' }, ruleset)
        .effect
    ).toBe('ask');
    // …and the grant still admits READS. A posture about changes says nothing
    // about looking, and taking the read away would silently narrow the grant.
    expect(
      evaluatePermission({ permission: 'fs.read', target: '/Users/jo/Design/hero.md' }, ruleset)
        .effect
    ).toBe('allow');
  });

  it('posture approve-in-granted allows writes ONLY inside granted folders', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        posture: 'approve-in-granted',
        folderGrants: [{ id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true }],
      })
    );
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Design/a/b.md' }, ruleset)
        .effect
    ).toBe('allow');
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/Users/jo/DesignEvil/b.md' }, ruleset)
        .effect
    ).toBe('ask');
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/etc/passwd' }, ruleset).effect
    ).toBe('ask');
  });

  // F-10: a writable folder grant used to cover create AND destroy at one risk
  // level, on every posture — the CARD layer's `<grant>/**` allow wins over
  // posture, so `ask-before-changes` was silently permissive too. Destroying
  // existing bytes is a separate permission key, granted by neither layer.
  describe('destroying an existing file is a separate permission (fs.overwrite)', () => {
    const writableGrant = {
      id: DESIGN_GRANT_ID,
      path: '/Users/jo/Design',
      read: true,
      write: true,
    };

    it('approve-in-granted: creates pass, overwrites ask', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({ posture: 'approve-in-granted', folderGrants: [writableGrant] })
      );
      expect(
        evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Design/new.md' }, ruleset)
          .effect
      ).toBe('allow');
      expect(
        evaluatePermission(
          { permission: 'fs.overwrite', target: '/Users/jo/Design/existing.md' },
          ruleset
        ).effect
      ).toBe('ask');
    });

    it('ask-before-changes: a create asks exactly like an overwrite does', () => {
      // Not a distinction this posture is allowed to draw. "Every file change
      // asks first" covers putting a new file somewhere just as much as
      // replacing one, and the card layer used to admit the create silently
      // (drive 2026-08-14, D-12).
      const ruleset = compileRulesetForAgent(
        baseInput({ posture: 'ask-before-changes', folderGrants: [writableGrant] })
      );
      expect(
        evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Design/new.md' }, ruleset)
          .effect
      ).toBe('ask');
      expect(
        evaluatePermission(
          { permission: 'fs.overwrite', target: '/Users/jo/Design/existing.md' },
          ruleset
        ).effect
      ).toBe('ask');
    });

    it('full-access allows overwrites; the hardline still denies them', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'full-access',
          permissionTier: 'full-access',
          folderGrants: [writableGrant],
          hardlineWritePatterns: ['/app-data/**'],
        })
      );
      expect(
        evaluatePermission({ permission: 'fs.overwrite', target: '/Users/jo/any.md' }, ruleset)
          .effect
      ).toBe('allow');
      expect(
        evaluatePermission(
          { permission: 'fs.overwrite', target: '/app-data/worksmith.db' },
          ruleset
        )
      ).toMatchObject({ effect: 'deny', matchedLayer: 'hardline' });
    });

    it("an 'Always allow' standing grant flips the overwrite ask to allow", () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'approve-in-granted',
          folderGrants: [writableGrant],
          approvalGrants: [
            {
              id: OVERWRITE_GRANT_ID,
              permissionKey: 'fs.overwrite',
              pattern: '/Users/jo/Design/**',
              expiresAt: null,
            },
          ],
        })
      );
      expect(
        evaluatePermission(
          { permission: 'fs.overwrite', target: '/Users/jo/Design/existing.md' },
          ruleset
        ).effect
      ).toBe('allow');
    });

    it('a folder grant cannot leak the overwrite permission onto a sibling directory', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({ posture: 'full-access', folderGrants: [writableGrant] })
      );
      // full-access is deliberately broad; the grant-scoped layers must not be
      // the thing that widens it, so check the scoped posture instead.
      const scoped = compileRulesetForAgent(
        baseInput({ posture: 'approve-in-granted', folderGrants: [writableGrant] })
      );
      expect(
        evaluatePermission({ permission: 'fs.write', target: '/Users/jo/DesignEvil/x.md' }, scoped)
          .effect
      ).toBe('ask');
      expect(
        evaluatePermission(
          { permission: 'fs.overwrite', target: '/Users/jo/DesignEvil/x.md' },
          scoped
        ).effect
      ).toBe('ask');
      expect(
        evaluatePermission({ permission: 'fs.overwrite', target: '/Users/jo/any.md' }, ruleset)
          .effect
      ).toBe('allow');
    });
  });

  /*
   * Running a program is not a filesystem act, and every surface that broadens
   * filesystem permission was written about FILES. `approve-in-granted` says a
   * folder grant admits writes inside it; a folder grant cannot bound where a
   * program goes once it is running, so it must not admit one. `full-access` is
   * the user's own blanket consent and does allow commands — but nothing
   * quieter does, and the hardline still refuses a command whose working
   * directory is protected.
   */
  describe('running a command is its own permission (shell.run)', () => {
    const writableGrant = {
      id: DESIGN_GRANT_ID,
      path: '/Users/jo/Design',
      read: true,
      write: true,
    };
    const runInGrant = { permission: 'shell.run', target: '/Users/jo/Design' };

    it('defaults to ask, and says so rather than relying on the fallthrough', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:shell.run',
            permission: 'shell.run',
            pattern: '**',
            action: 'ask',
          },
        ])
      );
      expect(evaluatePermission(runInGrant, ruleset)).toMatchObject({ effect: 'ask' });
    });

    it('a writable folder grant does not admit a command inside it', () => {
      for (const posture of ['ask-before-changes', 'approve-in-granted'] as const) {
        expect(
          evaluatePermission(
            runInGrant,
            compileRulesetForAgent(baseInput({ posture, folderGrants: [writableGrant] }))
          )
        ).toMatchObject({ effect: 'ask' });
      }
    });

    it('the auto-review tier does not admit a command either', () => {
      expect(
        evaluatePermission(
          runInGrant,
          compileRulesetForAgent(
            baseInput({ permissionTier: 'auto-review', folderGrants: [writableGrant] })
          )
        )
      ).toMatchObject({ effect: 'ask' });
    });

    it('full-access allows commands; the hardline still denies them', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'full-access',
          permissionTier: 'full-access',
          hardlineWritePatterns: ['/app-data/**'],
        })
      );
      expect(evaluatePermission(runInGrant, ruleset)).toMatchObject({ effect: 'allow' });
      expect(
        evaluatePermission({ permission: 'shell.run', target: '/app-data/runs' }, ruleset)
      ).toMatchObject({ effect: 'deny', matchedLayer: 'hardline' });
    });
  });

  /**
   * Reaching a connected app is a THIRD class, and the reasoning that kept
   * `shell.run` out of the folder-grant surfaces applies here with nothing left
   * over. A grant is a statement about paths; a capability has no path at all,
   * so `approve-in-granted` cannot describe it even in principle. `full-access`
   * admits it on the same reading as a command — the setting says "works
   * without asking", not "writes files without asking".
   *
   * Searching the catalog is separated from executing against it because they
   * are different acts: the search reads a locally-held list of what the user
   * already connected and reaches nothing, so gating it would put a card in
   * front of "what can you do?" and teach people to click through cards.
   */
  describe('reaching a connected app is its own permission (capability.execute)', () => {
    const writableGrant = {
      id: DESIGN_GRANT_ID,
      path: '/Users/jo/Design',
      read: true,
      write: true,
    };
    const execute = { permission: 'capability.execute', target: 'capability:linear/create_issue' };
    const search = { permission: 'capability.search', target: 'capability:*' };

    it('defaults execute to ask and search to allow, both stated', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:capability.execute',
            permission: 'capability.execute',
            pattern: '**',
            action: 'ask',
          },
          {
            id: 'builtin:defaults:capability.search',
            permission: 'capability.search',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(execute, ruleset)).toMatchObject({ effect: 'ask' });
      expect(evaluatePermission(search, ruleset)).toMatchObject({ effect: 'allow' });
    });

    it('no folder grant and no posture short of full access admits one', () => {
      for (const posture of ['ask-before-changes', 'approve-in-granted'] as const) {
        expect(
          evaluatePermission(
            execute,
            compileRulesetForAgent(baseInput({ posture, folderGrants: [writableGrant] }))
          )
        ).toMatchObject({ effect: 'ask' });
      }
      expect(
        evaluatePermission(
          execute,
          compileRulesetForAgent(
            baseInput({ permissionTier: 'auto-review', folderGrants: [writableGrant] })
          )
        )
      ).toMatchObject({ effect: 'ask' });
    });

    /**
     * Structural, not merely policy: a capability target is not a path, so a
     * grant pattern cannot match it however the compiler is later changed.
     */
    it('a folder-grant pattern can never match a capability target', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), execute.target)).toBe(false);
      expect(matchesPattern('/**', execute.target)).toBe(false);
    });

    it('full-access allows reaching a connected app', () => {
      for (const ruleset of [
        compileRulesetForAgent(baseInput({ posture: 'full-access' })),
        compileRulesetForAgent(baseInput({ permissionTier: 'full-access' })),
      ]) {
        expect(evaluatePermission(execute, ruleset)).toMatchObject({ effect: 'allow' });
      }
    });

    /**
     * The hardline blocklist is a list of absolute PATHS. Adding capability
     * keys to it would compile rules that can never match anything, which reads
     * as protection and is not — so the blocklist stays filesystem-only and the
     * absence is asserted rather than left to be discovered.
     */
    it('adds no unmatchable capability rules to the path-shaped hardline blocklist', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({ hardlineWritePatterns: ['/app-data/**'] })
      );
      expect(
        ruleset.hardlineBlocklist.some((rule) => rule.permission.startsWith('capability.'))
      ).toBe(false);
    });
  });

  /**
   * Reaching the network is a FOURTH class, and the strongest version of the
   * same argument: a command at least starts in a folder the grant named, and a
   * fetch has no path anywhere in it. A folder grant is consent about files on
   * this computer; no pattern over paths says anything about talking to a third
   * party.
   */
  describe('agent code runs only under Full access (code.run, code.publish)', () => {
    const writableGrant = {
      id: DESIGN_GRANT_ID,
      path: '/Users/jo/Design',
      read: true,
      write: true,
    };
    const calls = [
      { permission: 'code.run', target: 'job-scratch' },
      { permission: 'code.publish', target: 'job-publication' },
    ];

    it('is refused, not asked, on every posture and tier short of Full access', () => {
      const rulesets = [
        compileRulesetForAgent(baseInput()),
        compileRulesetForAgent(
          baseInput({ posture: 'ask-before-changes', folderGrants: [writableGrant] })
        ),
        compileRulesetForAgent(
          baseInput({ posture: 'approve-in-granted', folderGrants: [writableGrant] })
        ),
        compileRulesetForAgent(
          baseInput({ permissionTier: 'auto-review', folderGrants: [writableGrant] })
        ),
      ];
      for (const ruleset of rulesets)
        for (const call of calls)
          expect(evaluatePermission(call, ruleset), call.permission).toMatchObject({
            effect: 'deny',
          });
    });

    it('is allowed by either Full-access surface', () => {
      for (const ruleset of [
        compileRulesetForAgent(baseInput({ posture: 'full-access' })),
        compileRulesetForAgent(baseInput({ permissionTier: 'full-access' })),
      ])
        for (const call of calls)
          expect(evaluatePermission(call, ruleset), call.permission).toMatchObject({
            effect: 'allow',
          });
    });

    it('ignores a stray remembered grant, so code stays refused below Full access', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          approvalGrants: [
            { id: 'stray-grant', permissionKey: 'code.run', pattern: '**', expiresAt: null },
          ],
        })
      );
      const run = { permission: 'code.run', target: 'job-scratch' };
      expect(evaluatePermission(run, ruleset)).toMatchObject({ effect: 'deny' });
    });

    it('adds no unmatchable code rules to the path-shaped hardline blocklist', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({ hardlineWritePatterns: ['/app-data/**'] })
      );
      expect(ruleset.hardlineBlocklist.some((rule) => rule.permission.startsWith('code.'))).toBe(
        false
      );
    });
  });

  describe('reaching the network is its own permission (web.fetch)', () => {
    const writableGrant = {
      id: DESIGN_GRANT_ID,
      path: '/Users/jo/Design',
      read: true,
      write: true,
    };
    const fetchCall = { permission: 'web.fetch', target: 'https://example.com' };

    it('defaults to ask, and says so rather than relying on the fallthrough', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:web.fetch',
            permission: 'web.fetch',
            pattern: '**',
            action: 'ask',
          },
        ])
      );
      expect(evaluatePermission(fetchCall, ruleset)).toMatchObject({ effect: 'ask' });
    });

    it('no folder grant and no posture short of full access admits one', () => {
      for (const posture of ['ask-before-changes', 'approve-in-granted'] as const) {
        expect(
          evaluatePermission(
            fetchCall,
            compileRulesetForAgent(baseInput({ posture, folderGrants: [writableGrant] }))
          )
        ).toMatchObject({ effect: 'ask' });
      }
      expect(
        evaluatePermission(
          fetchCall,
          compileRulesetForAgent(
            baseInput({ permissionTier: 'auto-review', folderGrants: [writableGrant] })
          )
        )
      ).toMatchObject({ effect: 'ask' });
    });

    /**
     * Structural, mirroring the capability case: an origin is not a path, so a
     * grant pattern cannot match it however the compiler is later changed.
     */
    it('a folder-grant pattern can never match an origin', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), fetchCall.target)).toBe(false);
      expect(matchesPattern('/**', fetchCall.target)).toBe(false);
    });

    it('full-access allows a fetch', () => {
      for (const ruleset of [
        compileRulesetForAgent(baseInput({ posture: 'full-access' })),
        compileRulesetForAgent(baseInput({ permissionTier: 'full-access' })),
      ]) {
        expect(evaluatePermission(fetchCall, ruleset)).toMatchObject({ effect: 'allow' });
      }
    });

    /**
     * The hardline blocklist is a list of FILESYSTEM patterns. It cannot refuse
     * an origin, and compiling `deny web.fetch /app-data/**` would read to the
     * next person as protection that does not exist.
     */
    it('adds no unmatchable network rules to the path-shaped hardline blocklist', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({ hardlineWritePatterns: ['/app-data/**'] })
      );
      expect(ruleset.hardlineBlocklist.some((rule) => rule.permission === 'web.fetch')).toBe(false);
      expect(
        evaluatePermission(
          fetchCall,
          compileRulesetForAgent(
            baseInput({
              posture: 'full-access',
              permissionTier: 'full-access',
              hardlineWritePatterns: ['/app-data/**'],
            })
          )
        )
      ).toMatchObject({ effect: 'allow' });
    });
  });

  /**
   * Asking the user a question (`ask_user`) is the second allow-by-default
   * non-filesystem key after `a2a.message`, and on even stronger reasoning: the
   * call reaches nothing, changes nothing and spends nothing, and the person a
   * gate card would ask is the person the question is for.
   */
  describe('asking the user allows by default and stays overridable (user.ask)', () => {
    const askCall = { permission: 'user.ask', target: 'user:question' };

    it('states the allow in the defaults layer rather than leaving it to fallthrough', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:user.ask',
            permission: 'user.ask',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(askCall, ruleset)).toMatchObject({ effect: 'allow' });
    });

    it('still allows under the strictest posture — a question is not a change', () => {
      expect(
        evaluatePermission(
          askCall,
          compileRulesetForAgent(baseInput({ posture: 'ask-before-changes' }))
        )
      ).toMatchObject({ effect: 'allow' });
    });

    it('a folder-grant pattern can never match the question target', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), askCall.target)).toBe(false);
      expect(matchesPattern('/**', askCall.target)).toBe(false);
    });
  });

  it('posture full-access allows writes everywhere EXCEPT the hardline blocklist', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        posture: 'full-access',
        hardlineWritePatterns: ['/app-data/**', '/etc/**'],
      })
    );
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/Users/jo/anywhere.md' }, ruleset)
        .effect
    ).toBe('allow');
    const hardlined = evaluatePermission(
      { permission: 'fs.write', target: '/app-data/worksmith.db' },
      ruleset
    );
    expect(hardlined).toMatchObject({ effect: 'deny', matchedLayer: 'hardline' });
    expect(
      evaluatePermission({ permission: 'fs.edit', target: '/etc/hosts' }, ruleset).effect
    ).toBe('deny');
    // Reads are not hardlined — the blocklist blocks destructive access only.
    expect(
      evaluatePermission({ permission: 'fs.read', target: '/etc/hosts' }, ruleset).effect
    ).toBe('allow');
  });

  it('regime_b_grant_maps_to_card_path_rule: a read-only grant reads, and its writes ask', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        folderGrants: [{ id: NOTES_GRANT_ID, path: '/Users/jo/Notes', read: true, write: false }],
      })
    );
    const card = layerOf(ruleset, 'card');
    expect(card?.rules).toEqual([
      { id: NOTES_GRANT_ID, permission: 'fs.read', pattern: '/Users/jo/Notes/**', action: 'allow' },
      ...['fs.write', 'fs.edit', 'fs.overwrite'].map((permission) => ({
        id: NOTES_GRANT_ID,
        permission,
        pattern: '/Users/jo/Notes/**',
        action: 'ask',
      })),
    ]);
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Notes/a.md' }, ruleset).effect
    ).toBe('ask');
  });

  describe('a read-only share outranks every posture (CL-293)', () => {
    const readOnly = { id: NOTES_GRANT_ID, path: '/Users/jo/Notes', read: true, write: false };
    const writable = { id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true };

    it.each([
      'ask-before-changes',
      'approve-in-granted',
      'full-access',
    ] as const)('%s: every file write into it asks, and it still reads', (posture) => {
      const ruleset = compileRulesetForAgent(
        baseInput({ posture, folderGrants: [readOnly, writable] })
      );
      for (const permission of ['fs.write', 'fs.edit', 'fs.overwrite'])
        expect(
          evaluatePermission({ permission, target: '/Users/jo/Notes/a.md' }, ruleset),
          permission
        ).toMatchObject({ effect: 'ask', matchedRuleId: NOTES_GRANT_ID });
      expect(
        evaluatePermission({ permission: 'fs.read', target: '/Users/jo/Notes/a.md' }, ruleset)
          .effect
      ).toBe('allow');
    });

    it('two shares of the same folder that disagree ask, in either order', () => {
      const twin = { ...readOnly, id: 'folder-grant-twin', write: true };
      for (const folderGrants of [
        [readOnly, twin],
        [twin, readOnly],
      ]) {
        const ruleset = compileRulesetForAgent(baseInput({ posture: 'full-access', folderGrants }));
        expect(
          evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Notes/a.md' }, ruleset)
            .effect
        ).toBe('ask');
      }
    });

    it('the deeper share decides when one is inside the other, in either order', () => {
      const inner = (write: boolean) => ({
        id: 'folder-grant-inner',
        path: '/Users/jo/Notes/Drafts',
        read: true,
        write,
      });
      const outer = (write: boolean) => ({ ...readOnly, write });
      for (const [outerWrite, innerWrite, expected] of [
        [false, true, 'allow'],
        [true, false, 'ask'],
      ] as const) {
        for (const folderGrants of [
          [outer(outerWrite), inner(innerWrite)],
          [inner(innerWrite), outer(outerWrite)],
        ]) {
          const ruleset = compileRulesetForAgent(
            baseInput({ posture: 'full-access', folderGrants })
          );
          expect(
            evaluatePermission(
              { permission: 'fs.write', target: '/Users/jo/Notes/Drafts/a.md' },
              ruleset
            ).effect
          ).toBe(expected);
        }
      }
    });
  });

  it('regime_a_block_maps_to_deny, and read-only mode blocks every mutating capability', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        agentKeys: [agentKey({ readOnlyMode: true, writeCapability: 'allow' })],
      })
    );
    const card = layerOf(ruleset, 'card');
    expect(card?.rules).toEqual(
      expect.arrayContaining([
        {
          id: 'agent-key-1',
          permission: 'app.read',
          pattern: 'conn.connection-1',
          action: 'allow',
        },
        {
          id: 'agent-key-1',
          permission: 'app.write',
          pattern: 'conn.connection-1',
          action: 'deny',
        },
        { id: 'agent-key-1', permission: 'app.send', pattern: 'conn.connection-1', action: 'deny' },
        {
          id: 'agent-key-1',
          permission: 'app.delete',
          pattern: 'conn.connection-1',
          action: 'deny',
        },
      ])
    );
  });

  it('always_grant_to_session_layer: non-expired grants become session allows', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        approvalGrants: [
          {
            id: WRITE_GRANT_ID,
            permissionKey: 'fs.write',
            pattern: '/Users/jo/Design/**',
            expiresAt: null,
          },
        ],
      })
    );
    expect(layerOf(ruleset, 'session')?.rules).toEqual([
      {
        id: WRITE_GRANT_ID,
        permission: 'fs.write',
        pattern: '/Users/jo/Design/**',
        action: 'allow',
      },
    ]);
    // session_grant_flips_ask_to_allow
    expect(
      evaluatePermission({ permission: 'fs.write', target: '/Users/jo/Design/x.md' }, ruleset)
        .effect
    ).toBe('allow');
  });

  it('expired_grant_excluded: a soft-revoked grant contributes nothing', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        approvalGrants: [
          {
            id: 'approval-expired',
            permissionKey: 'fs.write',
            pattern: '/Users/jo/Design/**',
            expiresAt: '2026-07-01T00:00:00.000Z',
          },
        ],
      })
    );
    expect(layerOf(ruleset, 'session')?.rules).toEqual([]);
  });

  describe.each([
    'media.generate',
    'media.music',
  ])('generating media has a separate permission (%s)', (permission) => {
    const generation = {
      permission,
      target: permission === 'media.music' ? 'media:music-gen' : 'media:image-gen',
    };

    it('defaults to ask, and says so rather than relying on the fallthrough', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: `builtin:defaults:${permission}`,
            permission,
            pattern: '**',
            action: 'ask',
          },
        ])
      );
      expect(evaluatePermission(generation, ruleset)).toMatchObject({ effect: 'ask' });
    });

    it('cannot borrow a folder grant or a remembered approval', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'approve-in-granted',
          permissionTier: 'auto-review',
          folderGrants: [{ id: 'music-folder', path: '/', read: true, write: true }],
          approvalGrants: [
            { id: 'music-remembered', permissionKey: permission, pattern: '**', expiresAt: null },
          ],
        })
      );
      expect(evaluatePermission(generation, ruleset)).toMatchObject({ effect: 'ask' });
      expect(layerOf(ruleset, 'session')?.rules).toEqual([]);
    });

    it('broadens to allow only under the full-access tier', () => {
      const full = compileRulesetForAgent(
        baseInput({ posture: 'full-access', permissionTier: 'full-access' })
      );
      expect(evaluatePermission(generation, full)).toMatchObject({ effect: 'allow' });
    });
  });

  describe("an agent's own routines are their own permissions (schedule.*)", () => {
    it('defaults the four mutations to ask and the read to allow, all stated', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:schedule.create',
            permission: 'schedule.create',
            pattern: '**',
            action: 'ask',
          },
          {
            id: 'builtin:defaults:schedule.delete',
            permission: 'schedule.delete',
            pattern: '**',
            action: 'ask',
          },
          {
            id: 'builtin:defaults:schedule.list',
            permission: 'schedule.list',
            pattern: '**',
            action: 'allow',
          },
          {
            id: 'builtin:defaults:schedule.set_enabled',
            permission: 'schedule.set_enabled',
            pattern: '**',
            action: 'ask',
          },
          {
            id: 'builtin:defaults:schedule.update',
            permission: 'schedule.update',
            pattern: '**',
            action: 'ask',
          },
        ])
      );
      expect(
        evaluatePermission({ permission: 'schedule.create', target: 'schedule:new' }, ruleset)
      ).toMatchObject({ effect: 'ask' });
      expect(
        evaluatePermission({ permission: 'schedule.list', target: 'schedule:*' }, ruleset)
      ).toMatchObject({ effect: 'allow' });
    });

    it('is broadened by full-access for create, update and enable, never delete (L3-4 v1.1)', () => {
      // Full access says "works without asking … deleting still asks": changing
      // a routine is the agent's current work; deleting one still asks.
      const full = compileRulesetForAgent(
        baseInput({ posture: 'full-access', permissionTier: 'full-access' })
      );
      for (const permission of ['schedule.create', 'schedule.update', 'schedule.set_enabled'])
        expect(
          evaluatePermission({ permission, target: 'schedule:x' }, full),
          permission
        ).toMatchObject({ effect: 'allow' });
      expect(
        evaluatePermission({ permission: 'schedule.delete', target: 'schedule:x' }, full)
      ).toMatchObject({ effect: 'ask' });
    });
  });

  // L7-5: an agent changing its own name, description or instructions.
  // CL-577: rewriting its own instructions could persist a prompt injection into
  // every later run, so a persona change asks even under Full access.
  describe('an agent rewriting its own instructions always asks (agent.configure.persona)', () => {
    const persona = { permission: 'agent.configure.persona', target: 'agent:self' };

    it('asks under every posture and tier, Full access included', () => {
      for (const input of [
        baseInput(),
        baseInput({ posture: 'approve-in-granted' }),
        baseInput({ posture: 'full-access' }),
        baseInput({ posture: 'full-access', permissionTier: 'full-access' }),
      ]) {
        expect(evaluatePermission(persona, compileRulesetForAgent(input))).toMatchObject({
          effect: 'ask',
        });
      }
    });
  });

  describe('an agent configuring itself asks, unless under Full access (agent.configure)', () => {
    const configure = { permission: 'agent.configure', target: 'agent:self' };

    it('asks by default, whatever the posture short of Full access', () => {
      for (const posture of ['ask-before-changes', 'approve-in-granted'] as const) {
        const ruleset = compileRulesetForAgent(baseInput({ posture }));
        expect(evaluatePermission(configure, ruleset)).toMatchObject({ effect: 'ask' });
      }
      expect(layerOf(compileRulesetForAgent(baseInput()), 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:agent.configure',
            permission: 'agent.configure',
            pattern: '**',
            action: 'ask',
          },
        ])
      );
    });

    it('runs without a card under Full access, posture or tier', () => {
      for (const input of [
        baseInput({ posture: 'full-access' }),
        baseInput({ permissionTier: 'full-access' }),
      ]) {
        expect(evaluatePermission(configure, compileRulesetForAgent(input))).toMatchObject({
          effect: 'allow',
        });
      }
    });
  });

  describe('notifying the user is its own permission (notify.user)', () => {
    const ping = { permission: 'notify.user', target: 'notify:user' };

    it('allows by default, stated as a visible rule rather than assumed', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:notify.user',
            permission: 'notify.user',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(ping, ruleset)).toMatchObject({ effect: 'allow' });
    });

    /**
     * Structural, mirroring the capability and fetch cases: the target is not a
     * path, so a folder grant can never leak onto it however the compiler is
     * later changed.
     */
    it('a folder-grant pattern can never match the notify target', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), ping.target)).toBe(false);
      expect(matchesPattern('/**', ping.target)).toBe(false);
    });
  });

  // L2-3 (CL-182): without this defaults entry the key falls through to `ask`,
  // and the promised "no approval card" for reading an attached skill fails.
  describe('reading an attached skill is its own permission (skill.read)', () => {
    const read = { permission: 'skill.read', target: 'skill:attached' };

    it('allows by default, stated as a visible rule rather than assumed', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:skill.read',
            permission: 'skill.read',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(read, ruleset)).toMatchObject({ effect: 'allow' });
    });

    it('a folder-grant pattern can never match the skill target', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), read.target)).toBe(false);
      expect(matchesPattern('/**', read.target)).toBe(false);
    });
  });

  describe('staging an attached skill script is its own permission (skill.stage)', () => {
    const stage = { permission: 'skill.stage', target: 'skill:attached' };

    it('allows by default as a visible rule', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:skill.stage',
            permission: 'skill.stage',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(stage, ruleset)).toMatchObject({ effect: 'allow' });
    });

    it('cannot inherit an unrelated folder grant', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), stage.target)).toBe(false);
      expect(matchesPattern('/**', stage.target)).toBe(false);
    });
  });

  describe('reading a handed-over version is its own permission (artifact.read)', () => {
    const read = { permission: 'artifact.read', target: 'artifact:artifact-abc@2' };

    it('allows by default, stated as a visible rule a later layer can override', () => {
      const ruleset = compileRulesetForAgent(baseInput());
      expect(layerOf(ruleset, 'defaults')?.rules).toEqual(
        expect.arrayContaining([
          {
            id: 'builtin:defaults:artifact.read',
            permission: 'artifact.read',
            pattern: '**',
            action: 'allow',
          },
        ])
      );
      expect(evaluatePermission(read, ruleset)).toMatchObject({ effect: 'allow' });
    });

    it('a folder-grant pattern can never match a version target', () => {
      expect(matchesPattern(grantSubtreePattern('/Users/jo/Design'), read.target)).toBe(false);
      expect(matchesPattern('/**', read.target)).toBe(false);
    });
  });

  /*
   * Durable rule ids (plan §7 W0b item 7, §5 specificity row). The compiler is
   * the only place a product row's primary key can enter the permission system —
   * the evaluator is handed rules, never rows — so if an id is dropped here no
   * verdict downstream can ever report it.
   */
  describe('durable rule identity', () => {
    it('stamps the folder grant’s own id on every rule the grant produces', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'approve-in-granted',
          folderGrants: [
            { id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true },
          ],
        })
      );
      const fromGrant = ruleset.layers
        .flatMap((layer) => layer.rules)
        .filter((rule) => rule.pattern === '/Users/jo/Design/**');
      // read + write + edit in the card layer, and the write/edit pair the
      // posture layer emits — five projections of ONE grant, all naming it.
      expect(fromGrant).toHaveLength(5);
      expect(fromGrant.every((rule) => rule.id === DESIGN_GRANT_ID)).toBe(true);
    });

    it('stamps the approval grant’s own id on the session rule it produces', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          approvalGrants: [
            {
              id: OVERWRITE_GRANT_ID,
              permissionKey: 'fs.overwrite',
              pattern: '/Users/jo/Design/**',
              expiresAt: null,
            },
          ],
        })
      );
      expect(layerOf(ruleset, 'session')?.rules.map((rule) => rule.id)).toEqual([
        OVERWRITE_GRANT_ID,
      ]);
    });

    it('gives every emitted rule an id, so nothing falls back to a position', () => {
      const ruleset = compileRulesetForAgent(
        baseInput({
          posture: 'approve-in-granted',
          permissionTier: 'full-access',
          agentKeys: [agentKey()],
          folderGrants: [
            { id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true },
          ],
          approvalGrants: [
            {
              id: WRITE_GRANT_ID,
              permissionKey: 'fs.write',
              pattern: '/Users/jo/Design/**',
              expiresAt: null,
            },
          ],
          capabilityToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }],
        })
      );
      const rules = ruleset.layers.flatMap((layer) => layer.rules);
      expect(rules.length).toBeGreaterThan(0);
      expect(rules.filter((rule) => rule.id === undefined)).toEqual([]);
      // …and never a positional one, which is the format this work replaces.
      expect(rules.filter((rule) => /#\d+$/.test(rule.id ?? ''))).toEqual([]);
    });

    it('keeps ids stable across two compiles of the same rows', () => {
      const input = baseInput({
        posture: 'approve-in-granted',
        agentKeys: [agentKey()],
        folderGrants: [{ id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true }],
        capabilityToolDecisions: [{ toolSlug: 'GMAIL_SEND_EMAIL', mode: 'deny' }],
      });
      expect(compileRulesetForAgent(input).layers).toEqual(compileRulesetForAgent(input).layers);
    });
  });

  it('OVER-GRANT REGRESSION: block never yields allow, whatever the other layers say', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        posture: 'full-access',
        permissionTier: 'full-access',
        folderGrants: [{ id: 'grant-app-data', path: '/app-data', read: true, write: true }],
        approvalGrants: [
          {
            id: 'approval-app-data',
            permissionKey: 'fs.write',
            pattern: '/app-data/**',
            expiresAt: null,
          },
        ],
        hardlineWritePatterns: ['/app-data/**'],
      })
    );
    // Every layer screams allow; the hardline still denies.
    const decision = evaluatePermission(
      { permission: 'fs.write', target: '/app-data/worksmith.db' },
      ruleset
    );
    expect(decision).toMatchObject({ effect: 'deny', matchedLayer: 'hardline' });
  });

  it('OVER-GRANT REGRESSION: a folder grant cannot escape onto a sibling directory', () => {
    const ruleset = compileRulesetForAgent(
      baseInput({
        posture: 'approve-in-granted',
        folderGrants: [{ id: DESIGN_GRANT_ID, path: '/Users/jo/Design', read: true, write: true }],
      })
    );
    for (const sibling of [
      '/Users/jo/DesignEvil/payload.sh',
      '/Users/jo/Design-Evil/payload.sh',
      '/Users/jo/Designs/payload.sh',
    ]) {
      expect(evaluatePermission({ permission: 'fs.write', target: sibling }, ruleset).effect).toBe(
        'ask'
      );
    }
  });
});
