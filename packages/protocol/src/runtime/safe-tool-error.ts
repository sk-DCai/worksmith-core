import { z } from 'zod';
import { RUNTIME_LIMITS } from './limits.js';

/**
 * The opt-in contract for an APP-AUTHORED tool failure.
 *
 * The durable sanitizer blanks every `error` field it meets, because a tool
 * failure is normally raw provider text (an exception message, a stack, a host
 * path) that must never become durable, model-visible, rendered text. That rule
 * also ate the fs tools' OWN hand-written refusals — `No such file.` never
 * reached the transcript, so the agent guessed at the cause and the user could
 * not tell an I/O error from a blocked permission boundary.
 *
 * A value carrying {@link SAFE_TOOL_ERROR_KIND} asks the sanitizer to keep it.
 * The ask is honoured only when the value is byte-for-byte one of the canonical
 * pairs in {@link SAFE_TOOL_ERROR_DEFINITIONS} — same shape as
 * `publicErrorSchema`: the code must be in this enum and the message must be a
 * compile-time constant this repo authored. Provider output therefore cannot
 * smuggle anything through the marker: the best a spoofed payload can achieve
 * is to reproduce one of our own sentences. Everything else — a raw string, an
 * `Error`, a Node errno (`{ code: 'ENOENT', message: 'ENOENT: … /Users/…' }`),
 * a canonical message with an extra key — fails closed to the generic text.
 */
export const SAFE_TOOL_ERROR_KIND = 'worksmith.tool-error';

/** Why a tool operation could not be performed. */
export const safeToolErrorCodeSchema = z.enum([
  'out_of_grant',
  'not_found',
  'not_a_file',
  'not_a_directory',
  'already_exists',
  // Nothing went wrong on disk — the CALL was malformed in a way the schema
  // cannot express (a tool needing at least one of several optional filters).
  // Kept apart from `io_error` because the two imply opposite next moves: fix
  // the arguments, or stop and tell the user the host refused.
  'invalid_input',
  // A command was started and did not finish inside its wall-clock bound. Not
  // an `io_error`: nothing failed on the host, and the next move is to narrow
  // the work rather than to stop and tell the user.
  'timed_out',
  'cancelled',
  // A command RAN and reported failure itself. The tool did its job; the
  // program disagreed, and its own output is the explanation.
  'command_failed',
  // Nothing broke and nothing was refused on policy grounds — the world simply
  // moved on since the agent last looked. Kept apart from `io_error` because it
  // is RECOVERABLE by the agent alone (look again, re-apply), where an I/O error
  // is not, and apart from `invalid_input` because the call was well formed.
  'conflict',
  // A CONNECTED APP received the step and refused it. Kept apart from
  // `command_failed` because the shape, not just the sentence, has to say which
  // side answered: a process exit status is something this computer produced,
  // and a remote app's refusal is something it did not.
  'capability_failed',
  // The CALL was well-formed and the tool refused it on policy grounds — not a
  // permission the user could grant, not a malformed argument, and nothing that
  // failed on the host. Distinct from `out_of_grant`, which names a boundary the
  // user CAN move under Access; a refused network address is not a setting.
  'refused_by_policy',
  // A remote server answered, and its answer was a failure. The request
  // happened; the status is the explanation. Kept apart from `io_error` for the
  // same reason `command_failed` is: nothing on this computer went wrong.
  'http_error',
  // The thing is bigger than the tool will read. Not `io_error` (nothing
  // failed) and not truncation (which is disclosed on a SUCCESSFUL result) —
  // the next move is to ask for less, not to retry.
  'too_large',
  'io_error',
]);
export type SafeToolErrorCode = z.infer<typeof safeToolErrorCodeSchema>;

type SafeToolErrorDefinition = {
  readonly code: SafeToolErrorCode;
  readonly message: string;
};

/**
 * The closed catalog of app-authored refusals. A reason is finer-grained than a
 * code on purpose: three different `io_error` situations read very differently
 * to a user, and naming the difference is the whole point of this contract.
 */
export const SAFE_TOOL_ERROR_DEFINITIONS = {
  // Names the real blocker AND where to lift it. A refusal the user cannot act
  // on reads as a malfunction; "Access" is the agent surface that owns folder
  // grants (E2E finding F-12).
  out_of_grant: {
    code: 'out_of_grant',
    message:
      'That location is outside the folders this bot may use. Add the folder under Access to allow it.',
  },
  not_found: { code: 'not_found', message: 'No such file.' },
  not_a_file: { code: 'not_a_file', message: 'That path is not a file.' },
  already_exists: { code: 'already_exists', message: 'That file already exists.' },
  read_failed: { code: 'io_error', message: 'The file could not be read.' },
  command_cancelled: { code: 'cancelled', message: 'The command was stopped.' },
  write_cancelled: { code: 'cancelled', message: 'Stopped before the file was saved.' },
  write_failed: { code: 'io_error', message: 'The file could not be saved.' },
  stat_failed: { code: 'io_error', message: 'The file could not be inspected.' },
  link_not_readable: { code: 'io_error', message: 'That path is a link and cannot be read.' },
  link_not_writable: { code: 'io_error', message: 'That path is a link and cannot be written.' },
  // Enumerating a folder fails in ways opening a file does not, and each answer
  // implies a different next move: look somewhere else, read the path instead,
  // or stop because the host said no. Folding them into the file reasons would
  // reproduce F-03 — "No such file." is simply untrue of a missing folder.
  directory_not_found: { code: 'not_found', message: 'No such folder.' },
  not_a_directory: { code: 'not_a_directory', message: 'That path is not a folder.' },
  // TOOL-ERRORS-3: a FILE stands where the path needs a folder, inside a
  // granted folder. It used to read as `out_of_grant`, which sent the agent to
  // ask the person for Access it already had. Only ever returned for a place
  // inside a grant, so it reveals nothing a listing of that grant would not.
  not_a_folder: { code: 'not_a_directory', message: 'Part of that path is a file, not a folder.' },
  list_denied: { code: 'io_error', message: 'Access to that folder was refused.' },
  list_failed: { code: 'io_error', message: 'That folder could not be listed.' },
  // A search names WHERE to look and WHAT to look for, and the second half is
  // two optional filters. Neither supplied is the one mistake the input schema
  // cannot catch without turning a recoverable refusal into a schema failure
  // the model gets no sentence for, so it is authored here instead.
  search_needs_a_pattern: {
    code: 'invalid_input',
    message: 'Say what to search for: text to find inside the files, a file-name pattern, or both.',
  },
  search_failed: { code: 'io_error', message: 'That folder could not be searched.' },
  // Running a program fails in ways touching a file does not, and the seven
  // reasons below imply seven different next moves. Three are the CALL being
  // wrong (pick an allowed program, fix the arguments, stop writing shell
  // text), two are the run itself (it took too long, it reported failure) and
  // two are the host (the program is absent, the program would not start).
  // Flattening any of them together is F-03 one tool later.
  //
  // None of these names the allowlist's contents: the catalog is compile-time
  // constant text in the protocol, and the list of allowed programs lives with
  // the tools. The refusal carries it as a separate field instead, so the
  // model is told what it MAY run without the message going stale.
  command_not_allowed: {
    code: 'invalid_input',
    message: 'That program is not one this bot may run.',
  },
  command_arguments_not_allowed: {
    code: 'invalid_input',
    message: 'Those arguments are not allowed for that program.',
  },
  command_is_not_a_shell: {
    code: 'invalid_input',
    message:
      'This runs one program directly and no shell reads the text, so pipes, quotes, variables and chained commands are not interpreted. Give the program name on its own and each argument separately.',
  },
  command_timed_out: {
    code: 'timed_out',
    message: 'The command was stopped because it ran for too long.',
  },
  command_failed: { code: 'command_failed', message: 'The command ran and reported a failure.' },
  command_not_installed: {
    code: 'not_found',
    message: 'That program is not installed on this computer.',
  },
  command_start_failed: { code: 'io_error', message: 'The command could not be started.' },
  // The three ways a GUARDED write refuses, and they are three because they
  // imply three different next moves. Flattening them is F-03 exactly: "The file
  // could not be saved." is true of all three and useful for none.
  //
  // Drift. Nothing broke; the file moved on after the agent last read it, so
  // saving the copy the agent is holding would throw the other change away. The
  // sentence carries the recovery, because a refusal the model cannot act on
  // just becomes a report of failure to the user.
  file_changed_since_read: {
    code: 'conflict',
    message:
      'This file changed after it was last read, so saving now would discard that change. Read the file again and re-apply the change.',
  },
  // Contention. Another write to the SAME file is still running and this one
  // never started, so nothing on disk was touched. Waiting is the remedy, which
  // is why it is not an `io_error` — and it is not the shell tool's wall-clock
  // timeout either, so it says what it was waiting for.
  write_blocked: {
    code: 'timed_out',
    message: 'Another change to this same file is still being saved, so this one did not start.',
  },
  // The replacement step itself failed. The new contents were staged completely
  // and then could not be swapped in, which is the one outcome where saying the
  // original is UNCHANGED matters most: without it the model either retries
  // destructively or reports data loss that did not happen.
  write_not_replaced: {
    code: 'io_error',
    message: 'The new contents could not replace the original file, which is unchanged.',
  },
  // Reaching a CONNECTED APP through the capability facade fails in four ways,
  // and each implies a different next move: stop and tell the user the app is
  // down, search the catalog again, fix the arguments and retry, or read the
  // app's own explanation. Flattening any pair of them is F-03 one surface
  // further out — and further out is worse, because the model has no local
  // ground truth it can probe to work out which happened.
  //
  // The vocabulary is "connected app" throughout, never the protocol's name or
  // the word "server": these sentences are read by the same person the approval
  // card's banned-vocabulary rule protects, and neither word tells them
  // anything.
  workspace_app_blocked: {
    code: 'capability_failed',
    message: 'This app action is blocked by the workspace policy.',
  },
  capability_source_unreachable: {
    code: 'io_error',
    message: 'That connected app could not be reached.',
  },
  capability_unknown: {
    code: 'not_found',
    message: 'No connected app offers that capability.',
  },
  capability_arguments_invalid: {
    code: 'invalid_input',
    message: 'Those arguments do not match what that capability accepts.',
  },
  capability_failed: {
    code: 'capability_failed',
    message: 'The connected app received that step and reported a failure.',
  },
  // Reaching the network fails in ways touching a file or running a program
  // does not, and these eleven imply different next moves. Four are the URL
  // being wrong (fix the address, use http or https, use a normal web port,
  // take the sign-in details out), one is the policy refusing where it points,
  // two are the journey (a redirect went somewhere not allowed, or went round
  // in circles), two are the host (it never answered, it answered too slowly),
  // and two are the answer itself (too big to read, not text at all).
  //
  // Flattening any of them is F-03 one tool later, and the temptation is
  // stronger here: "the fetch failed" would cover all eleven and tell the model
  // nothing about whether to fix the call, pick another page, or stop.
  fetch_url_invalid: {
    code: 'invalid_input',
    message: 'That is not a valid web address.',
  },
  fetch_scheme_not_allowed: {
    code: 'invalid_input',
    message: 'Only http and https web addresses can be opened.',
  },
  fetch_port_not_allowed: {
    code: 'invalid_input',
    message: 'Only the standard web ports can be opened.',
  },
  fetch_credentials_in_url: {
    code: 'invalid_input',
    message:
      'That web address carries a sign-in detail, which is not sent. Remove it and try the plain address.',
  },
  // The SSRF refusal. It names what was refused without naming the address, so
  // the message stays a compile-time constant and cannot echo a target back.
  fetch_address_not_allowed: {
    code: 'refused_by_policy',
    message:
      'That address is on this computer or a private network, and this bot only opens public websites.',
  },
  fetch_redirect_not_allowed: {
    code: 'refused_by_policy',
    message: 'That website redirected somewhere this bot may not open, so nothing was read.',
  },
  fetch_too_many_redirects: {
    code: 'refused_by_policy',
    message: 'That website kept redirecting and no page was reached.',
  },
  fetch_dns_failed: {
    code: 'not_found',
    message: 'No website was found at that address.',
  },
  fetch_timed_out: {
    code: 'timed_out',
    message: 'The website took too long to answer.',
  },
  // Nothing answered: connection refused, TLS rejected, the socket died. The
  // host is the problem and the next move is to stop, not to fix the call.
  fetch_request_failed: {
    code: 'io_error',
    message: 'The website could not be reached.',
  },
  // A server DID answer, and said no. Distinct from the above because the
  // journey worked: the address was fine, the page is not there or not
  // permitted, and the next move is a different page rather than a retry.
  fetch_http_error: {
    code: 'http_error',
    message: 'The website answered with an error rather than a page.',
  },
  fetch_response_too_large: {
    code: 'too_large',
    message: 'That page is too large to read.',
  },
  fetch_content_type_not_readable: {
    code: 'invalid_input',
    message:
      'That address is a file rather than a readable page, so there is no text to bring back.',
  },
  fetch_content_not_readable: {
    code: 'invalid_input',
    message: 'That page did not contain readable text.',
  },
  // Authoring a binary spreadsheet fails in ways the text write cannot, and the
  // three below imply three different next moves: fix the file name, ask for a
  // smaller sheet, or stop because the file could not be built. A model that
  // pointed an .xlsx author at a `.csv` path would otherwise write zip bytes
  // under a name promising delimited text — the tool must refuse a name it
  // cannot honour rather than mislabel the format it produced.
  spreadsheet_path_not_xlsx: {
    code: 'invalid_input',
    message: 'This tool writes .xlsx spreadsheets, so the file name must end in .xlsx.',
  },
  // A bound on the STRUCTURED input, not on bytes: a sheet past the cell limit is
  // refused before serialization, so it costs nothing. The next move is to write
  // fewer cells, which is why it is not an io_error.
  spreadsheet_too_large: {
    code: 'too_large',
    message: 'That spreadsheet has too many cells to create. Write fewer rows or columns.',
  },
  // The rows were valid and the file could not be built from them — a serializer
  // failure, kept apart from write_failed (which is the DISK refusing the built
  // bytes) so the two point at different causes.
  spreadsheet_author_failed: {
    code: 'io_error',
    message: 'The spreadsheet could not be created.',
  },
  spreadsheet_layout_invalid: {
    code: 'invalid_input',
    message: "The spreadsheet's styles or layout don't match its rows and columns.",
  },
  spreadsheet_epoch_unsupported: {
    code: 'invalid_input',
    message: 'This tool only writes workbooks that use the 1900 date system.',
  },
  // W6's document operations. Each one names a DIFFERENT next move, which is the
  // whole reason they are separate reasons rather than one `document_failed`:
  // rename the file, open it in the app that owns it, or stop.
  document_path_extension_mismatch: {
    code: 'invalid_input',
    message: 'The file name does not end in the extension this tool writes.',
  },
  document_too_large: {
    code: 'too_large',
    message: 'That document has more content than this tool will write. Send fewer blocks.',
  },
  document_author_failed: {
    code: 'io_error',
    message: 'The document could not be created.',
  },
  // A READ refusal from the bounded parsers. Deliberately does not say WHICH
  // ceiling was hit: the reasons are `encrypted`, `decompression_bomb`,
  // `timeout` and their neighbours, and naming them to the model would let a
  // crafted document use the tool's own answer as an oracle for how the parser
  // is bounded. The user gets the specific reason in the panel, where it belongs.
  // W6: `fs.write_sheet` takes EITHER `rows` (one sheet) or `sheets` (several).
  // The exclusivity is enforced in `execute` and NOT in the input schema, and
  // that is deliberate rather than lazy — see the note on `writeSheetInputSchema`
  // — so it needs an authored refusal the model can act on.
  spreadsheet_sheets_ambiguous: {
    code: 'invalid_input',
    message:
      'Give either `rows` for a single sheet or `sheets` for several — not both, and not neither.',
  },
  // TOOL-ERR-1: a call the SDK refused before any tool ran. The model gets one
  // of these plus a `problems` list built from OUR schema (agent-core
  // tool-input-problems.ts), never the SDK's text, which echoes the input.
  tool_input_invalid: {
    code: 'invalid_input',
    message:
      "These arguments don't match what this tool accepts. Fix each item in `problems` and call it again.",
  },
  tool_input_not_json: {
    code: 'invalid_input',
    message:
      "The arguments were not valid JSON. Send one JSON object that matches the tool's input.",
  },
  tool_unknown: {
    code: 'not_found',
    message: 'No tool has that name. Call one of the tools in `availableTools`.',
  },
  document_unreadable: {
    code: 'invalid_input',
    message:
      'That file could not be read as the document its name claims. It may be password-protected, incomplete, or in a form this reader does not handle.',
  },
  // TOOL-ERRORS-1: the document readers used to answer `document_unreadable`
  // for a file that was simply too big, which sent the model hunting for a
  // password. Size is the file's own fact, not a parser ceiling, so it is no
  // oracle for how the parsers are bounded.
  document_too_large_to_read: {
    code: 'too_large',
    message: 'That file is larger than this tool will open.',
  },
  // TOOL-ERRORS-1: the host's own refusals, apart from `read_failed` and
  // `write_failed` because they imply the opposite next move — retrying cannot
  // help, and the person is the one who can.
  read_denied: { code: 'io_error', message: 'This Mac refused access to that file.' },
  write_denied: { code: 'io_error', message: 'This Mac refused to let the file be saved there.' },
  write_no_space: { code: 'io_error', message: 'The disk is full, so the file was not saved.' },
  // TOOL-ERRORS-1: a tool that THREW instead of answering. Its own text is raw
  // and never reaches the model; this sentence stands in for it, so the model
  // learns the call broke rather than reading a generic line about "the model".
  tool_failed: {
    code: 'io_error',
    message: 'The tool stopped on an unexpected error and gave no reason.',
  },
} as const satisfies Record<string, SafeToolErrorDefinition>;

/** Catalog key naming one authored refusal. */
export type SafeToolErrorReason = keyof typeof SAFE_TOOL_ERROR_DEFINITIONS;

export interface SafeToolError {
  readonly kind: typeof SAFE_TOOL_ERROR_KIND;
  readonly code: SafeToolErrorCode;
  readonly message: string;
}

const safeToolErrorObjectSchema = z
  .object({
    kind: z.literal(SAFE_TOOL_ERROR_KIND),
    code: safeToolErrorCodeSchema,
    message: z.string().min(1).max(RUNTIME_LIMITS.errorTextBytes),
  })
  .strict();

// Old checkpoints carry the previous persona noun. Recognize only those exact
// authored pairs and normalize them, so replay retains the refusal's meaning.
const CANONICAL_MESSAGES: ReadonlyMap<string, string> = new Map(
  Object.values(SAFE_TOOL_ERROR_DEFINITIONS).flatMap(({ code, message }) => {
    const legacy = message.replaceAll('this bot', 'this agent');
    return [
      [`${code}\u0000${message}`, message],
      ...(legacy === message ? [] : [[`${code}\u0000${legacy}`, message]]),
    ] as [string, string][];
  })
);

/** Only canonical, non-reflective authored messages are allowed to survive. */
export const safeToolErrorSchema = safeToolErrorObjectSchema
  .superRefine((value, context) => {
    if (!CANONICAL_MESSAGES.has(`${value.code}\u0000${value.message}`)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Safe tool errors must use a canonical catalog definition',
      });
    }
  })
  .transform((value) => ({
    ...value,
    message: CANONICAL_MESSAGES.get(`${value.code}\u0000${value.message}`) ?? value.message,
  }));

/** Build the marked, canonical failure a tool returns as `{ ok: false, error }`. */
export function createSafeToolError(reason: SafeToolErrorReason): SafeToolError {
  const definition = SAFE_TOOL_ERROR_DEFINITIONS[reason];
  return Object.freeze({
    kind: SAFE_TOOL_ERROR_KIND,
    code: definition.code,
    message: definition.message,
  });
}

/**
 * Narrow an untrusted value to a canonical authored failure, or null. The
 * returned object is REBUILT from the validated parts, so no extra property
 * from the input can ride along.
 */
export function readSafeToolError(value: unknown): SafeToolError | null {
  const parsed = safeToolErrorSchema.safeParse(value);
  if (!parsed.success) return null;
  return { kind: SAFE_TOOL_ERROR_KIND, code: parsed.data.code, message: parsed.data.message };
}
