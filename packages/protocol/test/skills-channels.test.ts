import { describe, expect, it } from 'vitest';
import { skillsChannels } from '../src/ipc/skills-channels.js';

describe('installed-skill IPC request authority', () => {
  it('accepts an empty install request and refuses every renderer-supplied folder path', () => {
    expect(skillsChannels.install.request.parse({})).toEqual({});
    expect(skillsChannels.install.request.safeParse({ path: '/tmp/untrusted' }).success).toBe(
      false
    );
    expect(skillsChannels.install.request.safeParse({ chosenPath: '/tmp/untrusted' }).success).toBe(
      false
    );
  });

  it('lists without input and removes only a named installed pack', () => {
    expect(skillsChannels.list.request.parse(undefined)).toBeUndefined();
    expect(skillsChannels.list.request.safeParse({ path: '/tmp/untrusted' }).success).toBe(false);
    expect(skillsChannels.remove.request.parse({ id: 'pack:reports' })).toEqual({
      id: 'pack:reports',
    });
    expect(skillsChannels.remove.request.safeParse({ id: 'worksmith:reports' }).success).toBe(
      false
    );
    expect(
      skillsChannels.remove.request.safeParse({ id: 'pack:reports', path: '/tmp/untrusted' })
        .success
    ).toBe(false);
  });
});
