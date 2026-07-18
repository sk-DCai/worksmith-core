import { z } from 'zod';

/**
 * Shared primitives reused across entity schemas.
 * Zod-first: `z.infer` is the only type source (ARCHITECTURE.md §6).
 */

export const idSchema = z.string().min(1);

/** ISO-8601 timestamp string. */
export const isoTimestampSchema = z.string().datetime();

/** Content hash used to pin plugin/skill installs (ARCHITECTURE.md §9). */
export const contentHashSchema = z.string().min(1);

export const nonnegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const riskProfileSchema = z.enum(['low', 'medium', 'high']);
export type RiskProfile = z.infer<typeof riskProfileSchema>;

/** Scope of an install: tied to a project or to the user. */
export const installScopeSchema = z.enum(['project', 'personal']);
export type InstallScope = z.infer<typeof installScopeSchema>;
