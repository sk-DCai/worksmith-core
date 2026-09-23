import { z } from 'zod';
import { RUNTIME_LIMITS, runtimeIdSchema, withSerializedByteCap } from '../runtime/index.js';

export const responseCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.responseBytes, label);

export const approvalTokenSchema = z
  .string()
  .min(16)
  .max(4_096)
  .regex(/^[A-Za-z0-9._~-]+$/u);

export const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

export const connectionIdSchema = runtimeIdSchema;
