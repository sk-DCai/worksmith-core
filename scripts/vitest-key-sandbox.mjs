// The key sandbox every package's vitest run starts in (CL-284).
//
// WHY. A red test once ran a key loader that read a developer's real key file,
// because the shell that launched vitest had the file's path exported, and an
// assertion printed a prefix of the key into a log. A test must never be able
// to reach a real credential, whatever the shell running it holds. So before
// any test file loads, this:
//
//   1. deletes every variable that points at a key file (`*_ENV_FILE`,
//      `*_KEY_FILE`, `*_TOKEN_FILE`) or carries a provider key or secret;
//   2. points HOME at a folder of this process's own under the temp dir, so
//      nothing reaches `~/.config`, `~/.aws` or any file a loader might default
//      to under the real home.
//
// A test that needs a key or a key file creates a synthetic one itself, under a
// temp folder, and passes its path in. It asserts booleans or fixed markers,
// never a secret-shaped value.

import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** Pointers to key files, and variables that carry a key, token or secret. */
const CREDENTIAL_VARIABLE =
  /(?:_ENV_FILE|_KEY_FILE|_TOKEN_FILE|_API_KEY|_SECRET|_SECRET_KEY|_ACCESS_KEY_ID|_SESSION_TOKEN|_BEARER_TOKEN(?:_[A-Z0-9]+)?)$/u;

/** Named because their names do not follow the patterns above. */
const NAMED = new Set([
  'COMPOSIO_API_KEY',
  'WORKSMITH_COMPOSIO_MANAGED_ACCOUNT_ID',
  'AWS_PROFILE',
  'XDG_CONFIG_HOME',
]);

for (const name of Object.keys(process.env)) {
  if (CREDENTIAL_VARIABLE.test(name) || NAMED.has(name)) delete process.env[name];
}

// Playwright finds its browsers under the real HOME's cache. They are binaries,
// not secrets, so keep reaching them after HOME moves (Playwright's own
// per-platform default, resolved before the move).
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(
  homedir(),
  process.platform === 'darwin'
    ? 'Library/Caches/ms-playwright'
    : process.platform === 'win32'
      ? 'AppData/Local/ms-playwright'
      : '.cache/ms-playwright'
);

const home = join(tmpdir(), 'worksmith-test-home', String(process.pid));
mkdirSync(home, { recursive: true });
process.env.HOME = home;
