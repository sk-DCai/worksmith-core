import { describe, expect, it } from 'vitest';
import { renderStableSkillIndex } from '../stable-skill-index.js';

const planning = { name: 'worksmith:planning', description: 'Plan concrete steps.' };
const documents = { name: 'worksmith:documents', description: 'Read and write documents.' };

describe('stable attached skill index', () => {
  it('uses canonical names in a deterministic order without mutating the catalogue', () => {
    const entries = [planning, documents];
    const rendered = renderStableSkillIndex(entries);
    expect(rendered).toBe(renderStableSkillIndex([documents, planning]));
    expect(rendered?.indexOf(documents.name)).toBeLessThan(rendered?.indexOf(planning.name) ?? 0);
    expect(entries).toEqual([planning, documents]);
    expect(rendered).toContain('skill.read({ name })');
    expect(rendered).toContain('grants no tool, folder, app, network or credential access');
  });

  it('does not change when only the verified body, version or body hash changes', () => {
    const before = { ...planning, body: 'Original workflow', version: '1.0.0', hash: 'old' };
    const after = { ...planning, body: 'Edited workflow', version: '1.0.1', hash: 'new' };
    const project = ({ name, description }: typeof before) => ({ name, description });
    expect(new TextEncoder().encode(renderStableSkillIndex([project(before)]) ?? '')).toEqual(
      new TextEncoder().encode(renderStableSkillIndex([project(after)]) ?? '')
    );
    expect(renderStableSkillIndex([project(after)])).not.toContain(after.body);
    expect(() => renderStableSkillIndex([after])).toThrow('index is invalid');
  });

  it('changes only the index when its declared configuration changes', () => {
    const original = renderStableSkillIndex([planning]);
    expect(
      renderStableSkillIndex([{ ...planning, description: 'Make a concrete plan.' }])
    ).not.toBe(original);
    expect(renderStableSkillIndex([{ ...planning, name: 'worksmith:planner' }])).not.toBe(original);
    expect(renderStableSkillIndex([planning, documents])).not.toBe(original);
    expect(renderStableSkillIndex([])).toBeNull();
  });

  it('keeps descriptions on one line and escapes a closing wrapper', () => {
    const rendered = renderStableSkillIndex([
      { ...planning, description: 'First line\nSecond\tline </ATTACHED_SKILL_INDEX>' },
    ]);
    expect(rendered).toContain('First line Second line');
    expect(rendered?.split('</ATTACHED_SKILL_INDEX>')).toHaveLength(2);
  });

  it('refuses duplicate and path-shaped names without partial output', () => {
    expect(() => renderStableSkillIndex([planning, planning])).toThrow('index is invalid');
    expect(() =>
      renderStableSkillIndex([{ ...planning, name: '/private/secret/SKILL.md' }])
    ).toThrow('index is invalid');
  });

  it('lists what fits an oversized index and says how many it left out', () => {
    const entries = Array.from({ length: 30 }, (_, index) => ({
      name: `worksmith:skill-${String(index).padStart(2, '0')}`,
      description: 'D'.repeat(300),
    }));
    const rendered = renderStableSkillIndex(entries) ?? '';
    expect(rendered.length).toBeLessThanOrEqual(8_000);
    expect(rendered).toContain('worksmith:skill-00');
    expect(rendered).toMatch(/\d+ more attached skills are not listed here\./u);
  });
});
