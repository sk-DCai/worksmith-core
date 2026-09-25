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
//
// NOT COVERED: the macOS keychain. It is found through the keychain search
// list, not through files under HOME, so moving HOME does not hide it. No test
// may touch the login keychain: a test that needs one creates its own keychain
// or uses a mock, as the app's launches use `--use-mock-keychain`.

import { mkdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
import { afterAll } from 'vitest';

/** Pointers to key files, and variables that carry a key, token or secret. */
const CREDENTIAL_VARIABLE =
  /(?:_ENV_FILE|_KEY_FILE|_TOKEN_FILE|_API_KEY|_SECRET|_SECRET_KEY|_ACCESS_KEY|_ACCESS_KEY_ID|_TOKEN|_BEARER_TOKEN_[A-Z0-9]+|_PASSWORD|_CREDENTIALS)$/u;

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

// One home per worker (vitest's thread workers share a pid), removed after
// each test file and made again by the next one. Not on process exit: vitest
// ends its workers with a signal, and exit handlers do not run then.
const home = join(tmpdir(), 'worksmith-test-home', `${process.pid}-${threadId}`);
mkdirSync(home, { recursive: true });
process.env.HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
