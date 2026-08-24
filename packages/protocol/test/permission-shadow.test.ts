// The seam between the SOAK POLICY and its wire schemas.
//
// The policy lives in `permission-shadow-soak.ts`, which imports nothing so
// `scripts/shadow-report.mjs` can execute it under Node's type stripping; the
// zod schemas live beside it and are built from the same literal tuples. What is
// under test here is that those two halves cannot drift: the schemas must accept
// exactly what the policy produces, and the enums must list exactly what the
// policy's unions allow.
//
// It is a RUNTIME check rather than an assignability assertion on purpose. zod
// infers a mutable array where the policy returns a readonly one, and contorting
// either side to satisfy the other would be type gymnastics; parsing real values
// proves the thing that actually matters.

import { describe, expect, it } from 'vitest';
import {
  GOLDEN_RULE_CLASSES,
  PERMISSION_SHADOW_BLOCKERS,
  PERMISSION_SHADOW_CLASSES,
  PERMISSION_SHADOW_DIRECTIONS,
  PERMISSION_SHADOW_DISPOSITIONS,
  PERMISSION_SHADOW_SOAK,
  permissionShadowBlockerSchema,
  permissionShadowClassSchema,
  permissionShadowDirectionSchema,
  permissionShadowDispositionSchema,
  permissionShadowReadiness,
  permissionShadowReadinessSchema,
  permissionShadowReportSchema,
  summarizePermissionShadowRows,
} from '../src/index.js';

const rows = [
  {
    direction: 'tightened',
    class: 'specificity_narrowed',
    disposition: 'pending',
    corpusClass: 'nested-folder-grant',
  },
  {
    direction: 'widened',
    class: 'specificity_widened',
    disposition: 'pending',
    corpusClass: null,
  },
] as const;

describe('the fold and the schema agree', () => {
  it('produces a report the wire schema accepts', () => {
    const report = summarizePermissionShadowRows({
      rows: [...rows],
      decisionsObserved: 12,
      firstObservedDay: '2026-08-01',
    });
    expect(() => permissionShadowReportSchema.parse(report)).not.toThrow();
    expect(report).toMatchObject({
      disagreements: 2,
      tightened: 1,
      widened: 1,
      unexplainedAllowRegressions: 1,
      observationStartedAt: '2026-08-01T00:00:00.000Z',
      corpusClassesExercised: ['nested-folder-grant'],
    });
  });

  it('produces a readiness the wire schema accepts', () => {
    const report = summarizePermissionShadowRows({
      rows: [],
      decisionsObserved: 0,
      firstObservedDay: null,
    });
    const readiness = permissionShadowReadiness({
      report,
      now: '2026-08-24T00:00:00.000Z',
      corpusClasses: GOLDEN_RULE_CLASSES,
    });
    expect(() => permissionShadowReadinessSchema.parse(readiness)).not.toThrow();
    expect(readiness.blockers).toEqual([
      'window_too_short',
      'too_few_decisions',
      'corpus_incomplete',
    ]);
  });

  it('empties the window rather than dating it by guesswork', () => {
    const report = summarizePermissionShadowRows({
      rows: [],
      decisionsObserved: 0,
      firstObservedDay: null,
    });
    expect(report.observationStartedAt).toBeNull();
    expect(
      permissionShadowReadiness({
        report,
        now: '2026-08-24T00:00:00.000Z',
        corpusClasses: [],
      }).observedDays
    ).toBe(0);
  });
});

describe('every enum is built from the policy, not beside it', () => {
  it.each([
    ['direction', permissionShadowDirectionSchema, PERMISSION_SHADOW_DIRECTIONS],
    ['class', permissionShadowClassSchema, PERMISSION_SHADOW_CLASSES],
    ['disposition', permissionShadowDispositionSchema, PERMISSION_SHADOW_DISPOSITIONS],
    ['blocker', permissionShadowBlockerSchema, PERMISSION_SHADOW_BLOCKERS],
  ])('%s', (_name, schema, values) => {
    expect(schema.options).toEqual([...values]);
    for (const value of values) expect(() => schema.parse(value)).not.toThrow();
  });

  it('states the exit floors once', () => {
    expect(PERMISSION_SHADOW_SOAK).toEqual({ minimumDays: 14, minimumDecisions: 500 });
  });
});
