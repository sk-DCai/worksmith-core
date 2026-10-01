import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import { CodeOutcomeUnknownError, CodeRunRefusedError, type CodeToolPort } from './code-port.js';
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
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    {
      message:
        'Must be a path relative to the scratch folder: no leading `/`, no `\\`, no control characters and no empty, `.` or `..` parts.',
    }
  );

/**
 * code.run's input. Its refinements are invisible to the provider JSON Schema,
 * so the tool fingerprint a resumed turn must match (run-agent-turn.ts) reads
 * this semantic identity instead. BUMP the version whenever the accepted input
 * changes (a field, a limit, a refinement): a resumed job must then be refused.
 */
export function codeRunInputSchema(maximumSeconds: number) {
  const schema = z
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
      message:
        'Give exactly one of `script` (inline code) or `path` (a scratch file), not both and not neither.',
    });
  return registerToolSchemaSemanticIdentity(schema, `code.run.input@v1:max=${maximumSeconds}`);
}

export const codePublishInputSchema = z
  .object({
    path: scratchRelativePathSchema,
    target: z.string().min(1).max(4096),
  })
  .strict();

/**
 * What the model may send: `path` as a plain string, so a full scratch path the
 * model copied from code.run's output is not an input error. The trusted port
 * narrows it to {@link codePublishInputSchema} (relative to the job's scratch).
 */
export const codePublishToolInputSchema = z
  .object({
    path: z.string().min(1).max(4096),
    target: z.string().min(1).max(4096),
  })
  .strict();

export interface CodeToolContext {
  readonly port?: CodeToolPort;
  /** Trusted composition only. No env switch or model input can enable this. */
  readonly enabled?: boolean;
  readonly posture: () => string;
  /** Supplied from C3's wall-time limit, not chosen by the script. */
  readonly maximumSeconds: number;
  /** What the installed toolchain holds, in plain words, for the model. */
  readonly toolchain?: string;
}

const unavailable = () => ({
  ok: false as const,
  reason: 'unavailable' as const,
  note: 'Code execution is not available for this job.',
});
/** What the model is told for a named refusal; any other refusal gets the generic line. */
const REFUSAL_NOTES: Partial<Record<CodeRunRefusedError['reason'], string>> = {
  publication_not_applied: 'Publication was not applied. A new admitted attempt may retry.',
  // Both bounds count the granted folders AND the protected set, which can be
  // the bigger side (a large browser profile), so a narrower folder may not help.
  protected_input:
    'Code cannot run with these folders, so nothing ran: one holds another name for a protected file, or these folders and the protected places on this Mac (app data, browser profiles) hold too many files to check. If these folders are large, ask the person for a narrower one; otherwise tell the person.',
  protected_check_timed_out:
    'The safety check on these folders and the protected places on this Mac took too long, so nothing ran. This Mac may be busy: try once more in a little while, not straight away. If it happens again, tell the person, and ask for a narrower folder if these folders are large.',
  // TOOLCHAIN-RETRY-1: each download was already retried; a later code.run starts
  // the install again from the archives that verified, so a retry is honest.
  toolchain_unavailable:
    "Python and Node couldn't finish installing on this Mac, so nothing ran. Tell the person; running code again in a minute tries the installation again.",
  grant_too_broad:
    'Code cannot run while this agent can use a folder that holds protected files, such as the whole home folder. Ask the person for a narrower folder.',
  not_from_finished_run:
    "This file isn't from a finished code run in this job, or it changed since. Nothing was published; run the script again, then publish.",
  target_unavailable:
    "Nothing was published: the target isn't a file in a folder this agent can edit, or it's inside a Worksmith folder. Publish to a path in a Read and edit folder.",
  target_conflict:
    "Nothing was published: a file is already at the target that code.publish didn't put there (written with fs.write, say), or it changed during the publish. If that file already holds what you want, you're done; otherwise publish to a new file name.",
  publication_waits_for_job:
    'Another job in this task is still running. Publishing waits until it finishes.',
};

function failure(error: unknown, operation: 'run' | 'publish') {
  if (error instanceof CodeOutcomeUnknownError)
    return {
      ok: false as const,
      reason: 'outcome_unknown' as const,
      note: 'The publication outcome is uncertain. Resolve it before publishing again.',
    };
  if (error instanceof CodeRunRefusedError)
    return {
      ok: false as const,
      reason: 'refused' as const,
      refusal: error.reason,
      retryAllowed:
        error.reason === 'publication_not_applied' ||
        error.reason === 'protected_check_timed_out' ||
        error.reason === 'toolchain_unavailable',
      note:
        REFUSAL_NOTES[error.reason] ??
        (operation === 'run'
          ? 'Code execution was refused. No successful execution is claimed.'
          : 'Publication was refused. No publication success is claimed.'),
    };
  if (error instanceof z.ZodError)
    return {
      ok: false as const,
      reason: 'invalid_arguments' as const,
      note: 'The code tool arguments are invalid.',
    };
  // Let the existing turn-loop boundary log and sanitize unexpected failures.
  throw error;
}

/** Default OFF: only the trusted composition's `enabled` (C3's RUNNER_ENABLED) turns it on. */
export function buildCodeTools(context: CodeToolContext): ToolSet {
  const port = context.port;
  if (context.enabled !== true || !port || context.posture() !== 'full-access') return {};
  const publish = port.publish?.bind(port);
  return {
    'code.run': attachGatedToolMetadata(
      tool({
        description: [
          'Run Node or Python with read-only granted inputs and private job scratch. No network.',
          publish
            ? 'This does not publish files; use code.publish after successful execution.'
            : 'Files it writes stay in scratch.',
          context.toolchain,
        ]
          .filter((part) => part !== undefined)
          .join(' '),
        inputSchema: codeRunInputSchema(context.maximumSeconds),
        async execute(input, control) {
          if (context.posture() !== 'full-access') return unavailable();
          try {
            const result = await port.run(
              codeRunInputSchema(context.maximumSeconds).parse(input),
              control
            );
            return {
              ok: true as const,
              ...result,
              ...(result.truncated || result.logTruncated
                ? {
                    // Two different facts: a trimmed excerpt loses nothing; a capped log does.
                    note: result.logTruncated
                      ? `The excerpt is trimmed and ${result.droppedBytes} bytes were dropped from the log. Read fullOutputPath for the output that was kept.`
                      : 'The excerpt is trimmed. Read fullOutputPath for the full output.',
                  }
                : {}),
            };
          } catch (error) {
            return failure(error, 'run');
          }
        },
      }),
      {
        permissionKey: CODE_RUN_PERMISSION_KEY,
        riskProfile: 'high',
        targetKind: 'capability',
        summarize: (input) => {
          const parsed = codeRunInputSchema(context.maximumSeconds).safeParse(input);
          const scriptName = parsed.success
            ? (echoToolArgument(parsed.data.path, 160) ?? 'inline script')
            : 'Code';
          return {
            question: parsed.success
              ? `Run ${parsed.data.language} ${scriptName} in this job’s private workspace?`
              : 'Review this code execution request?',
            redactedArgs: parsed.success ? { language: parsed.data.language, scriptName } : {},
            riskProfile: 'high',
            target: 'job-scratch',
          };
        },
      }
    ),
    ...(publish === undefined
      ? {}
      : {
          'code.publish': attachGatedToolMetadata(
            tool({
              description:
                'Publish one file a successful code.run wrote in scratch to a granted folder, as a new version; earlier versions are kept. `path` is the file in scratch (as filesChanged lists it), `target` the full path to publish to. Failed or stopped executions cannot publish.',
              inputSchema: codePublishToolInputSchema,
              async execute(input, control) {
                if (context.posture() !== 'full-access') return unavailable();
                try {
                  return {
                    ok: true as const,
                    receipt: await publish(codePublishToolInputSchema.parse(input), control),
                  };
                } catch (error) {
                  return failure(error, 'publish');
                }
              },
            }),
            {
              permissionKey: CODE_PUBLISH_PERMISSION_KEY,
              riskProfile: 'high',
              targetKind: 'capability',
              summarize: (input) => {
                const parsed = codePublishToolInputSchema.safeParse(input);
                const path = parsed.success ? echoToolArgument(parsed.data.path, 160) : null;
                const target = parsed.success ? echoToolArgument(parsed.data.target, 160) : null;
                return {
                  question:
                    path && target
                      ? `Publish ${path} to ${target} as a new version?`
                      : 'Review this output publication request?',
                  redactedArgs: path && target ? { path, target } : {},
                  riskProfile: 'high',
                  target: 'job-publication',
                };
              },
            }
          ),
        }),
  };
}
