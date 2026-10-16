import { z } from 'zod';

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'waiting_for_credit',
  'reconciling',
  'outcome_unknown',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const terminalRunStatusSchema = z.enum(['completed', 'failed', 'cancelled']);

export const resumableRunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_for_approval',
  'waiting_for_credit',
  'reconciling',
  'outcome_unknown',
]);
export type ResumableRunStatus = z.infer<typeof resumableRunStatusSchema>;
