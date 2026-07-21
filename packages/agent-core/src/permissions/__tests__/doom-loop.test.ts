import { describe, expect, it } from 'vitest';

import { DoomLoopTracker } from '../doom-loop.js';

describe('DoomLoopTracker', () => {
  it('does not fire on the first two identical observations', () => {
    const tracker = new DoomLoopTracker();
    expect(tracker.observe('fs.write', 'hash-a')).toBe(false);
    expect(tracker.observe('fs.write', 'hash-a')).toBe(false);
  });

  it('fires when the last three observations are identical (same tool and hash)', () => {
    const tracker = new DoomLoopTracker();
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-a');
    expect(tracker.observe('fs.write', 'hash-a')).toBe(true);
  });

  it('does not fire when the tool name differs on the third call', () => {
    const tracker = new DoomLoopTracker();
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-a');
    expect(tracker.observe('fs.read', 'hash-a')).toBe(false);
  });

  it('does not fire when the input hash differs on the third call', () => {
    const tracker = new DoomLoopTracker();
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-a');
    expect(tracker.observe('fs.write', 'hash-b')).toBe(false);
  });

  it('only considers the last three observations (a broken streak resets)', () => {
    const tracker = new DoomLoopTracker();
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-b'); // breaks the streak
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-a');
    expect(tracker.observe('fs.write', 'hash-a')).toBe(true);
  });

  it('keeps firing while a long identical run continues', () => {
    const tracker = new DoomLoopTracker();
    tracker.observe('fs.write', 'hash-a');
    tracker.observe('fs.write', 'hash-a');
    expect(tracker.observe('fs.write', 'hash-a')).toBe(true);
    expect(tracker.observe('fs.write', 'hash-a')).toBe(true);
  });

  it('keeps per-instance state isolated between trackers', () => {
    const first = new DoomLoopTracker();
    const second = new DoomLoopTracker();
    first.observe('fs.write', 'hash-a');
    first.observe('fs.write', 'hash-a');
    // second tracker has seen nothing identical yet
    expect(second.observe('fs.write', 'hash-a')).toBe(false);
    expect(first.observe('fs.write', 'hash-a')).toBe(true);
  });
});
