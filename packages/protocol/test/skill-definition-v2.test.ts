import { describe, expect, it } from 'vitest';
import {
  loadedSkillContextSchema,
  SKILL_LOADING_LIMITS,
  skillDefinitionSchema,
  skillTurnBudgetFromKindTotals,
} from '../src/entities/skill-definition.js';

const hash = `sha256:${'a'.repeat(64)}`;
const base = {
  id: 'pack:pdf-processing',
  name: 'pdf-processing',
  formatVersion: 2,
  version: '1.0.0',
  description: 'a'.repeat(1024),
  contentHash: hash,
  folderHash: hash,
  files: [{ path: 'SKILL.md', size: 100, sha256: hash }],
  requiredTools: [],
  optionalTools: [],
  requiredCapabilities: [],
  optionalCapabilities: [],
  riskProfile: 'low',
  sourceName: 'A person',
  sourcePath: 'SKILL.md',
  source: { kind: 'folder', originalPath: '/selected/pdf-processing' },
  metadata: { title: 'PDF processing' },
};

describe('Agent Skills v2 definition', () => {
  it('pins the current skill budget and chooses the largest measured kind total', () => {
    expect(SKILL_LOADING_LIMITS.bodyChars).toBe(6000);
    expect(SKILL_LOADING_LIMITS.totalBodyChars).toBe(11000);
    // On-demand reads have their own run bound; one file stays within the fragment cap.
    expect(SKILL_LOADING_LIMITS.readChars).toBe(64000);
    expect(SKILL_LOADING_LIMITS.fragmentChars).toBe(14000);
    expect(skillTurnBudgetFromKindTotals([5_526, 5_545, 5_778])).toBe(
      SKILL_LOADING_LIMITS.totalBodyChars
    );
    expect(skillTurnBudgetFromKindTotals([])).toBe(11000);
    expect(skillTurnBudgetFromKindTotals([3000, 9000, 10999])).toBe(11000);
    expect(skillTurnBudgetFromKindTotals([9200, 15000, 12000])).toBe(15000);
  });

  it('admits an installed loaded body with the same bounded context contract', () => {
    const context = {
      kind: 'verified-installed',
      skills: [{ id: 'pack:pdf-processing', version: '1.0.0', contentHash: hash, body: '# Body' }],
    };
    expect(loadedSkillContextSchema.safeParse(context).success).toBe(true);
    expect(loadedSkillContextSchema.safeParse({ ...context, kind: 'unverified' }).success).toBe(
      false
    );
  });

  it('accepts a pack identity, full spec description and folder provenance', () => {
    expect(skillDefinitionSchema.safeParse(base).success).toBe(true);
  });

  it.each([
    'pack:-bad',
    'pack:bad-',
    'pack:bad--name',
    'pack:UPPER',
    'another:pdf-processing',
  ])('rejects invalid canonical id %s', (id) => {
    expect(skillDefinitionSchema.safeParse({ ...base, id }).success).toBe(false);
  });

  it('rejects format 1 and untyped metadata', () => {
    expect(skillDefinitionSchema.safeParse({ ...base, formatVersion: 1 }).success).toBe(false);
    expect(skillDefinitionSchema.safeParse({ ...base, metadata: { title: 4 } }).success).toBe(
      false
    );
  });

  it('rejects file paths that escape the folder and duplicate file records', () => {
    expect(
      skillDefinitionSchema.safeParse({
        ...base,
        files: [{ path: '../outside', size: 100, sha256: hash }],
      }).success
    ).toBe(false);
    expect(
      skillDefinitionSchema.safeParse({
        ...base,
        files: [base.files[0], base.files[0]],
      }).success
    ).toBe(false);
  });

  it('keeps the existing requirement arrays and body hash', () => {
    const definition = skillDefinitionSchema.parse({
      ...base,
      requiredTools: ['fs.read'],
      requiredCapabilities: ['fs.read'],
    });
    expect(definition.requiredTools).toEqual(['fs.read']);
    expect(definition.requiredCapabilities).toEqual(['fs.read']);
    expect(definition.contentHash).toBe(hash);
  });
});
