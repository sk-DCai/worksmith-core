import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// CL-284: no test can reach a real key file or the real HOME.
export default defineConfig({
  test: {
    setupFiles: [fileURLToPath(new URL('../../scripts/vitest-key-sandbox.mjs', import.meta.url))],
    // A loaded gate deschedules workers for seconds; same 30 s floor as protocol and channels.
    testTimeout: 30_000,
  },
});
