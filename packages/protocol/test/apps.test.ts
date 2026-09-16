import { describe, expect, it } from 'vitest';
import {
  STARTER_APP_REGISTRY,
  starterAppRegistrySchema,
  starterAppRegistryEntrySchema,
} from '../src/index.js';

describe('STARTER_APP_REGISTRY', () => {
  it('contains the four approved starter apps and parses as public protocol data', () => {
    expect(() => starterAppRegistrySchema.parse(STARTER_APP_REGISTRY)).not.toThrow();
    expect(STARTER_APP_REGISTRY.map((entry) => entry.appId)).toEqual([
      'gmail',
      'google-drive',
      'google-calendar',
      'slack',
    ]);
    expect(Object.isFrozen(STARTER_APP_REGISTRY)).toBe(true);
    expect(STARTER_APP_REGISTRY.every((entry) => Object.isFrozen(entry))).toBe(true);
    expect(STARTER_APP_REGISTRY.every((entry) => Object.isFrozen(entry.starterTools))).toBe(true);
  });

  it('keeps app ids, toolkits and tool slugs unique', () => {
    const appIds = STARTER_APP_REGISTRY.map((entry) => entry.appId);
    const toolkits = STARTER_APP_REGISTRY.map((entry) => entry.toolkit);
    const tools = STARTER_APP_REGISTRY.flatMap((entry) => entry.starterTools);
    expect(new Set(appIds).size).toBe(appIds.length);
    expect(new Set(toolkits).size).toBe(toolkits.length);
    expect(new Set(tools).size).toBe(tools.length);
  });

  it('rejects an empty or open-ended starter tool selection', () => {
    const entry = STARTER_APP_REGISTRY[0];
    expect(entry).toBeDefined();
    expect(starterAppRegistryEntrySchema.safeParse({ ...entry, starterTools: [] }).success).toBe(
      false
    );
    expect(starterAppRegistryEntrySchema.safeParse({ ...entry, dynamicTools: true }).success).toBe(
      false
    );
  });
});
