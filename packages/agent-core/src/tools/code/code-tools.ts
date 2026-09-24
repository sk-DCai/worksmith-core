import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import { CodeOutcomeUnknownError, type CodeToolPort } from './code-port.js';
import { CODE_PUBLISH_PERMISSION_KEY, CODE_RUN_PERMISSION_KEY } from './permission-keys.js';

export const scratchRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !/\p{Cc}/u.test(path) &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );

export function codeRunInputSchema(maximumSeconds: number) {
  return z
    .object({
      language: z.enum(['python', 'node']),
      script: z.string().min(1).max(131_072).optional(),
      path: scratchRelativePathSchema.optional(),
      args: z
        .array(
          z
            .string()
            .max(4096)
            .refine((arg) => !arg.includes('\0'))
        )
        .max(128)
        .optional(),
      timeoutSeconds: z.number().int().positive().max(maximumSeconds).optional(),
    })
    .strict()
    .refine((value) => (value.script === undefined) !== (value.path === undefined), {
      message: 'Provide one inline script or one scratch path.',
    });
}

export const codePublishInputSchema = z
  .object({
    path: scratchRelativePathSchema,
    target: z.string().min(1).max(4096),
  })
  .strict();

export interface CodeToolContext {
  readonly port?: CodeToolPort;
  /** Trusted composition only. No env switch or model input can enable this. */
  readonly enabledForL3_5Tests?: boolean;
  readonly posture: () => string;
  /** Supplied from C3's wall-time limit, not chosen by the script. */
  readonly maximumSeconds: number;
}

const unavailable = () => ({
  ok: false as const,
  reason: 'unavailable' as const,
  note: 'Code execution is not available for this job.',
});
const refused = () => ({
  ok: false as const,
  reason: 'refused' as const,
  note: 'The operation could not be confirmed. No publication success is claimed.',
});
const failure = (error: unknown) =>
  error instanceof CodeOutcomeUnknownError
    ? {
        ok: false as const,
        reason: 'outcome_unknown' as const,
        note: 'The publication outcome is uncertain. Resolve it before publishing again.',
      }
    : refused();

/** Default OFF. The production launcher remains unwired until the L3-5 proof. */
export function buildCodeTools(context: CodeToolContext): ToolSet {
  const port = context.port;
  if (context.enabledForL3_5Tests !== true || !port || context.posture() !== 'full-access')
    return {};
  return {
    'code.run': attachGatedToolMetadata(
      tool({
        description:
          'Run Node or Python with read-only granted inputs and private job scratch. No network. This does not publish files; use code.publish after successful execution.',
        inputSchema: codeRunInputSchema(context.maximumSeconds),
        async execute(input, control) {
          if (context.posture() !== 'full-access') return unavailable();
          try {
            return {
              ok: true as const,
              ...(await port.run(codeRunInputSchema(context.maximumSeconds).parse(input), control)),
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),
      {
        permissionKey: CODE_RUN_PERMISSION_KEY,
        riskProfile: 'high',
        targetKind: 'capability',
        summarize: () => ({
          question: 'Run code in this job’s private workspace?',
          redactedArgs: {},
          riskProfile: 'high',
          target: 'job-scratch',
        }),
      }
    ),
    'code.publish': attachGatedToolMetadata(
      tool({
        description:
          'Publish one completed scratch file through the output registry as a new version. Existing versions are retained. Failed or stopped executions cannot publish.',
        inputSchema: codePublishInputSchema,
        async execute(input, control) {
          if (context.posture() !== 'full-access') return unavailable();
          try {
            return {
              ok: true as const,
              receipt: await port.publish(codePublishInputSchema.parse(input), control),
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),
      {
        permissionKey: CODE_PUBLISH_PERMISSION_KEY,
        riskProfile: 'high',
        targetKind: 'capability',
        summarize: () => ({
          question: 'Publish this job’s completed output as a new version?',
          redactedArgs: {},
          riskProfile: 'high',
          target: 'job-publication',
        }),
      }
    ),
  };
}
