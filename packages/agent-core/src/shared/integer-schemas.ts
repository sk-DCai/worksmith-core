import { z } from 'zod';

export const nonnegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const positiveSafeIntegerSchema = nonnegativeSafeIntegerSchema.positive();
