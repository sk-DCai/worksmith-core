import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The protocol suite's time budget, from a measured baseline.
 *
 * MEASURED (2026-09-23, isolated, load ~3): the slowest test here that does not
 * already declare its own budget is `run-stream-retention.test.ts` "retains a
 * long answer that the old 4,096-chunk cap would have failed" at 0.328 s (it
 * carries an explicit 30 s), and `desk-channels.test.ts` "defaults the limit and
 * round-trips a page" — the one that actually timed out on a gate — measures
 * 16 ms.
 *
 * BUDGET = max(30 s, 30x the slowest measured test) = 30 s. The floor is what
 * matters here: 16 ms against a 5 s default is a 300x margin on paper, and it
 * still went red, because a loaded box does not only slow a test in proportion
 * to its work — it deschedules the whole worker for seconds at a time. No
 * multiple of 16 ms would have helped; a floor does.
 *
 * `hookTimeout` stays at vitest's 10 s default. A hook timeout is paid PER TEST
 * rather than once (a `beforeEach` that never resolves costs 10 s x the tests in
 * the file), and no file in this package uses `beforeEach` at all, so there is
 * nothing here for a larger hook budget to buy.
 */
export default defineConfig({
  test: {
    // CL-284: no test can reach a real key file or the real HOME.
    setupFiles: [fileURLToPath(new URL('../../scripts/vitest-key-sandbox.mjs', import.meta.url))],
    testTimeout: 30_000,
  },
});
