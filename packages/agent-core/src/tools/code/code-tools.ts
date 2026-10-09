import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { registerToolSchemaSemanticIdentity } from '../../turn-loop/tool-definition-fingerprint.js';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import {
  CodeOutcomeUnknownError,
  CodeRunRefusedError,
  type CodeToolPort,
  type ToolchainInstallFailure,
} from './code-port.js';
import { CODE_PUBLISH_PERMISSION_KEY, CODE_RUN_PERMISSION_KEY } from './permission-keys.js';

const SCRATCH_RELATIVE_RULE =
  'Must be a path relative to the scratch folder: no leading `/`, no `\\`, no control characters and no empty, `.` or `..` parts.';
const ONE_SCRIPT_SOURCE_RULE =
  'Give exactly one of `script` (inline code) or `path` (a scratch file), not both and not neither.';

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
    { message: SCRATCH_RELATIVE_RULE }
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
      message: ONE_SCRIPT_SOURCE_RULE,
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

interface RefusalAdvice {
  /** What happened, then what to try next. */
  readonly note: string;
  /** True only when the same call, unchanged, may succeed (after a wait the note names). */
  readonly retryAllowed: boolean;
}

/**
 * What the model is told for each refusal (TOOL-ERRORS-2). Total over every
 * reason, so a new one does not compile until someone decides its advice.
 */
const REFUSALS: Readonly<Record<CodeRunRefusedError['reason'], RefusalAdvice>> = {
  // The switch is off, the reaper is missing, or the run left Full access: all
  // stay so for this job, whatever the model does.
  runner_unavailable: {
    note: "Code can't run in this job: the code runner is switched off or not working on this Mac, or this agent no longer has Full access. Nothing ran, and trying again won't help. Carry on without running code if you can; otherwise tell the person.",
    retryAllowed: false,
  },
  // Every call asks the reaper again (#417), so a later call can pass.
  tree_unconfirmed: {
    note: "Worksmith couldn't confirm that this job's earlier or current code has fully stopped, so no result is reported. Wait a moment, then run it once more; if this happens again, tell the person.",
    retryAllowed: true,
  },
  inputs_revoked: {
    note: 'Access to a folder this job uses was turned off, so it did not go ahead. Ask the person before trying again; do not work around it.',
    retryAllowed: false,
  },
  not_a_scratch_file: {
    note: "Nothing ran: `path` must name a file that already exists in this job's scratch folder, relative to it (as filesChanged lists it), and not a link. Write the script under the scratch folder and run it from there, or pass the code inline as `script`.",
    retryAllowed: false,
  },
  too_many_files: {
    note: 'The script ran but changed more than 1,024 files in scratch, so its result is not reported and none of its files can be published. Change it to write fewer files per run (combine them, or split the work over several runs), then run it again.',
    retryAllowed: false,
  },
  publication_not_applied: {
    note: 'Publication was not applied. A new admitted attempt may retry.',
    retryAllowed: true,
  },
  // Both bounds count the granted folders AND the protected set, which can be
  // the bigger side (a large browser profile), so a narrower folder may not help.
  protected_input: {
    note: 'Code cannot run with these folders, so nothing ran: one holds another name for a protected file, or these folders and the protected places on this Mac (app data, browser profiles) hold too many files to check. If these folders are large, ask the person for a narrower one; otherwise tell the person.',
    retryAllowed: false,
  },
  protected_check_timed_out: {
    note: 'The safety check on these folders and the protected places on this Mac took too long, so nothing ran. This Mac may be busy: try once more in a little while, not straight away. If it happens again, tell the person, and ask for a narrower folder if these folders are large.',
    retryAllowed: true,
  },
  // TOOLCHAIN-RETRY-1: each download was already retried; a later code.run starts
  // the install again from the archives that verified, so a retry is honest.
  // A known kind of failure gets its own advice (INSTALL_FAILURES).
  toolchain_unavailable: {
    note: "Python and Node couldn't finish installing on this Mac, so nothing ran. Tell the person; running code again in a minute tries the installation again.",
    retryAllowed: true,
  },
  grant_too_broad: {
    note: 'Code cannot run while this agent can use a folder that holds protected files, such as the whole home folder. Ask the person for a narrower folder.',
    retryAllowed: false,
  },
  not_from_finished_run: {
    note: "This file isn't from a finished code run in this job, or it changed since. Nothing was published; run the script again, then publish.",
    retryAllowed: false,
  },
  target_unavailable: {
    note: "Nothing was published: the target isn't a file in a folder this agent can edit, or it's inside a Worksmith folder. Publish to a path in a Read and edit folder.",
    retryAllowed: false,
  },
  target_conflict: {
    note: "Nothing was published: a file is already at the target that code.publish didn't put there (written with fs.write, say), or it changed during the publish. If that file already holds what you want, you're done: a file you wrote with fs.write needs no publishing. To check a website you wrote, call inspect_output with the path of its index.html; Worksmith registers the site and shows it. Otherwise publish to a new file name.",
    retryAllowed: false,
  },
  publication_waits_for_job: {
    note: 'Another job in this task is still running. Publishing waits until it finishes.',
    retryAllowed: false,
  },
  // The same bytes fail the same way, so only a different file can succeed.
  workbook_not_prepared: {
    note: "Nothing was published: Worksmith couldn't open this workbook to recalculate its formulas, and publishing the same file again fails the same way. Check the script saved a valid .xlsx, build it again more simply and publish the new file, or write the workbook with fs.write_sheet. If neither works, tell the person.",
    retryAllowed: false,
  },
};

/** A failed install whose kind is known: only a download that kept failing is worth retrying. */
const INSTALL_FAILURES: Readonly<Record<ToolchainInstallFailure, RefusalAdvice>> = {
  network: {
    note: "Python and Node couldn't finish installing because the download kept failing, so nothing ran. Run code again in a minute: the installation picks up from what already downloaded. If it fails again, tell the person their internet connection may be down.",
    retryAllowed: true,
  },
  no_space: {
    note: "Python and Node couldn't be installed because this Mac's disk is full, so nothing ran. Trying again won't help until space is freed: tell the person to free some disk space, then run code again.",
    retryAllowed: false,
  },
  file: {
    note: "Python and Node couldn't be installed because Worksmith couldn't write to its tools folder on this Mac, so nothing ran. Trying again won't help: tell the person.",
    retryAllowed: false,
  },
};

/** Our own refine sentences: fixed text, so repeating one never echoes the model's input. */
const OWN_RULES: ReadonlySet<string> = new Set([SCRATCH_RELATIVE_RULE, ONE_SCRIPT_SOURCE_RULE]);
const MAX_NAMED_ARGUMENTS = 8;

/**
 * Names the arguments that failed (`path`, `args.1`), never their values: a
 * path holds only our schema's keys and array positions. Unknown keys the
 * model invented are not echoed (their issue's path is the whole call).
 */
function invalidArguments(error: z.ZodError, operation: 'run' | 'publish') {
  const named = [...new Set(error.issues.map((issue) => issue.path.join('.')))]
    .filter((path) => path !== '')
    .slice(0, MAX_NAMED_ARGUMENTS);
  const rules = [
    ...new Set(
      error.issues.flatMap((issue) =>
        issue.code === 'custom' && OWN_RULES.has(issue.message) ? [issue.message] : []
      )
    ),
  ];
  return {
    ok: false as const,
    reason: 'invalid_arguments' as const,
    ...(named.length > 0 ? { invalidArguments: named } : {}),
    note: [
      operation === 'run' ? 'Nothing ran:' : 'Nothing was published:',
      named.length > 0
        ? `these arguments are invalid: ${named.map((path) => `\`${path}\``).join(', ')}.`
        : 'the arguments are invalid.',
      ...rules,
      'Fix them and call again.',
    ].join(' '),
  };
}

function failure(error: unknown, operation: 'run' | 'publish') {
  if (error instanceof CodeOutcomeUnknownError)
    return {
      ok: false as const,
      reason: 'outcome_unknown' as const,
      note: 'The publication outcome is uncertain. Resolve it before publishing again.',
    };
  if (error instanceof CodeRunRefusedError) {
    const kind = error.reason === 'toolchain_unavailable' ? error.installFailure : undefined;
    const advice = kind === undefined ? REFUSALS[error.reason] : INSTALL_FAILURES[kind];
    return {
      ok: false as const,
      reason: 'refused' as const,
      refusal: error.reason,
      ...(kind === undefined ? {} : { installFailure: kind }),
      retryAllowed: advice.retryAllowed,
      note: advice.note,
    };
  }
  if (error instanceof z.ZodError) return invalidArguments(error, operation);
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
