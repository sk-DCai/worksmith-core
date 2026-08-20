import { describe, expect, it } from 'vitest';

import {
  clampTimeout,
  DeadlineExpiredError,
  MAX_SAFE_TIMEOUT_MS,
  resolveTimeout,
  runWithDeadline,
} from '../deadline.js';

const never = () => new Promise<string>(() => {});

describe('clampTimeout', () => {
  it('passes an ordinary value through', () => {
    expect(clampTimeout(30_000)).toBe(30_000);
  });

  it('treats unset as unbounded', () => {
    expect(clampTimeout(undefined)).toBeUndefined();
    expect(clampTimeout(null)).toBeUndefined();
  });

  it('treats non-positive values as the explicit "unbounded" request', () => {
    expect(clampTimeout(0)).toBeUndefined();
    expect(clampTimeout(-1)).toBeUndefined();
  });

  it('caps a value a timer would otherwise wrap and fire immediately on', () => {
    expect(clampTimeout(MAX_SAFE_TIMEOUT_MS + 1)).toBe(MAX_SAFE_TIMEOUT_MS);
    expect(clampTimeout(Number.MAX_SAFE_INTEGER)).toBe(MAX_SAFE_TIMEOUT_MS);
  });

  it('treats garbage as unset instead of throwing into the protected path', () => {
    expect(clampTimeout('not a number')).toBeUndefined();
    expect(clampTimeout(Number.NaN)).toBeUndefined();
    expect(clampTimeout(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampTimeout(true)).toBeUndefined();
  });

  it('accepts a numeric string, floored', () => {
    expect(clampTimeout('1500.9')).toBe(1500);
  });
});

describe('resolveTimeout', () => {
  it('prefers the configured value', () => {
    expect(resolveTimeout({ configured: 10, legacy: 20, fallback: 30 })).toBe(10);
  });

  it('falls back through legacy to the default', () => {
    expect(resolveTimeout({ legacy: 20, fallback: 30 })).toBe(20);
    expect(resolveTimeout({ fallback: 30 })).toBe(30);
    expect(resolveTimeout({})).toBeUndefined();
  });

  it('falls THROUGH an invalid value rather than resolving it as unbounded', () => {
    expect(resolveTimeout({ configured: 'oops', fallback: 30 })).toBe(30);
    expect(resolveTimeout({ configured: true, fallback: 30 })).toBe(30);
    expect(resolveTimeout({ configured: Number.NaN, legacy: 'nope', fallback: 30 })).toBe(30);
  });

  it('stops at an explicit non-positive value (unbounded is a decision, not a typo)', () => {
    expect(resolveTimeout({ configured: 0, fallback: 30 })).toBeUndefined();
  });

  it('clamps whichever source wins', () => {
    expect(resolveTimeout({ configured: MAX_SAFE_TIMEOUT_MS * 4 })).toBe(MAX_SAFE_TIMEOUT_MS);
  });
});

describe('runWithDeadline', () => {
  it('returns the operation value when it finishes in time', async () => {
    await expect(runWithDeadline(async () => 'ok', { timeoutMs: 1_000, label: 'x' })).resolves.toBe(
      'ok'
    );
  });

  it('runs unbounded when no timeout resolves', async () => {
    await expect(
      runWithDeadline(async () => 'ok', { timeoutMs: undefined, label: 'x' })
    ).resolves.toBe('ok');
  });

  it('reifies OUR timeout as a distinct error, never a transport failure', async () => {
    await expect(
      runWithDeadline(never, { timeoutMs: 5, label: 'tool.call' })
    ).rejects.toBeInstanceOf(DeadlineExpiredError);
  });

  it('aborts the operation signal when the deadline expires', async () => {
    let observed: AbortSignal | undefined;
    await expect(
      runWithDeadline(
        (signal) => {
          observed = signal;
          return never();
        },
        { timeoutMs: 5, label: 'tool.call' }
      )
    ).rejects.toBeInstanceOf(DeadlineExpiredError);
    expect(observed?.aborted).toBe(true);
  });

  it('propagates an operation failure unchanged', async () => {
    const failure = new Error('tool blew up');
    await expect(
      runWithDeadline(
        async () => {
          throw failure;
        },
        { timeoutMs: 1_000, label: 'x' }
      )
    ).rejects.toBe(failure);
  });

  it('lets an outer signal abort the operation', async () => {
    const controller = new AbortController();
    let observed: AbortSignal | undefined;
    const running = runWithDeadline(
      (signal) => {
        observed = signal;
        return new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('aborted'), { once: true });
        });
      },
      { timeoutMs: 10_000, label: 'x', signal: controller.signal }
    );
    controller.abort();
    await expect(running).resolves.toBe('aborted');
    expect(observed?.aborted).toBe(true);
  });

  it('does not hand back a result the caller was already told expired', async () => {
    let settle: ((value: string) => void) | undefined;
    const running = runWithDeadline(
      () =>
        new Promise<string>((resolve) => {
          settle = resolve;
        }),
      { timeoutMs: 5, label: 'x' }
    );
    await expect(running).rejects.toBeInstanceOf(DeadlineExpiredError);
    settle?.('too late');
  });
});
