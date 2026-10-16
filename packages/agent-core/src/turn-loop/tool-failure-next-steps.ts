import {
  readSafeToolError,
  SAFE_TOOL_ERROR_DEFINITIONS,
  type SafeToolErrorReason,
} from '@worksmith/protocol';

/**
 * TOOL-ERRORS-1: what the MODEL should do after each authored tool failure.
 *
 * A catalog message says what went wrong, in words the person may also read on
 * the tool row. It often does not say whether trying again can help, and a model
 * that cannot tell "retry" from "change the call" from "stop and tell the
 * person" either loops on a dead end or gives up on a blip. This table adds that
 * verdict, on the model's copy of the result only.
 *
 * Every reason is listed, so a new catalog entry fails to compile until someone
 * decides its next step. `null` means the message already says what to do.
 */
const NEXT_STEPS = {
  out_of_grant:
    'Retrying the same path will not help. Use a path inside a folder this agent may use, or ask the person to add the folder under Access. If the path is inside one, check that no part of it is a file rather than a folder.',
  not_found:
    'Check the path: list the folder to see what is there, then call again with the right name.',
  not_a_file: 'Give the path of a file, not a folder. List the folder to find the file you want.',
  already_exists: 'Choose a new file name, or read the existing file and change it instead.',
  read_failed:
    'Nothing shows the call was wrong. Try once more; if it fails again, tell the person the file could not be read.',
  // NEXT-STEPS-2: as FALLBACK-SAVE-1 below, the permitted route leads and
  // asking is the fallback wherever one exists (CL-1751).
  read_denied:
    "Retrying will not help. Use the same information from a granted folder if a copy is there, carry on with the rest of the work, then tell the person which file macOS blocked. Ask only if the job can't go on without it.",
  command_cancelled: 'It was stopped on purpose. Do not run it again unless the person asks.',
  write_cancelled: 'It was stopped on purpose. Do not save again unless the person asks.',
  write_failed:
    'Nothing shows the call was wrong. Try once more; if it fails again, save it in another granted folder this agent may write, finish the rest of the work, then tell the person where it went and why. Ask only if no granted folder can be written.',
  // FALLBACK-SAVE-1: the action leads and asking is the fallback. With "save
  // elsewhere, or tell the person" as equal choices, a live run asked the
  // person what to do although its own folder was writable (CL-1719).
  write_denied:
    'Retrying will not help. Save it somewhere this agent may still write, such as a clearly named new folder inside a granted read-and-write folder, finish the rest of the work, then tell the person where it went and why. Ask only if no granted folder can be written.',
  write_no_space: 'Retrying will not help until space is freed. Tell the person the disk is full.',
  stat_failed: 'Try once more; if it fails again, tell the person the file could not be checked.',
  link_not_readable:
    'Links are not followed. Read the file the link points to by its own path, if it is in a granted folder.',
  link_not_writable:
    'Links are not written through. Save to the real file by its own path, or choose a new file name.',
  directory_not_found:
    'Check the path: list the parent folder to see what is there, then call again.',
  not_a_directory: 'Give the path of a folder, or read the file directly.',
  not_a_folder:
    'Part of this path is a file, not a folder: `fileInTheWay` names it, inside the granted folder. Choose another path, or rename that file, then try again. Access is not the problem.',
  list_denied:
    "Retrying will not help. Use another granted folder if what you need is there, carry on with the rest of the work, then tell the person which folder macOS blocked. Ask only if the job can't go on without it.",
  list_failed:
    "Try once more; if it fails again, carry on with what you can reach in other granted folders, then tell the person which folder could not be listed. Ask only if the job can't go on without it.",
  search_needs_a_pattern: null,
  search_failed: 'Try once more; if it fails again, search a smaller folder or list it instead.',
  command_not_allowed:
    'Retrying will be refused again. Use a program from `allowedCommands`, or do the work with another tool.',
  command_arguments_not_allowed: 'Change the arguments; the same ones will be refused again.',
  command_is_not_a_shell: null,
  command_timed_out:
    'The same command will time out again. Narrow it (a smaller folder, fewer files) and run it again.',
  command_failed:
    'Read `stderr` and `stdout` for the cause, fix the command or what it works on, then run it again.',
  command_not_installed: 'Retrying will not help. Use a different program or tool.',
  command_start_failed:
    'Try once more; if it fails again, do the work with a different tool, then tell the person the program would not start. Ask only if no other tool can do it.',
  file_changed_since_read: null,
  write_blocked: 'Nothing was changed. Wait a moment, then save again.',
  write_not_replaced:
    "The original is intact. Try once more; if it fails again, save it under a new name, finish the rest of the work, then tell the person the new name and that the original is unchanged. Ask only if it can't be saved under any name.",
  workspace_app_blocked:
    'The workspace blocks this app action. Retrying the same action will not help. Tell the person it needs a workspace policy change.',
  capability_source_unreachable:
    'Try once more in a moment. If it fails again, tell the person the app may need reconnecting under Apps.',
  capability_unknown:
    'Search the capabilities again and use a name exactly as a search result lists it.',
  capability_arguments_invalid: 'Fix each item in `problems` and call it again.',
  capability_failed:
    "The app's own reason is in `text`. Change the request if it says what was wrong; otherwise tell the person.",
  fetch_url_invalid: 'Fix the address and try again.',
  fetch_scheme_not_allowed: 'Use an http or https address.',
  fetch_port_not_allowed: 'Use the address without a port, or with a standard web port.',
  fetch_credentials_in_url: null,
  fetch_address_not_allowed: 'Retrying will not help. Use a public website instead.',
  fetch_redirect_not_allowed: 'Retrying will not help. Try a different page or site.',
  fetch_too_many_redirects: 'Retrying will not help. Try a different page or site.',
  fetch_dns_failed:
    'Check the address for a typo. If it is right, the site may not exist: try a different one.',
  fetch_timed_out: 'Try once more; if it times out again, try a different page or site.',
  fetch_request_failed:
    'Try once more; if it fails again, the site may be down: use a different site with the same information, then tell the person which site failed. Ask only if no other source will do.',
  fetch_http_error:
    '`status` says why. Retry once for a 429 or 5xx status; for any other status, check the address or try a different page.',
  fetch_response_too_large: 'Retrying will not help. Fetch a smaller or more specific page.',
  fetch_content_type_not_readable:
    'Retrying will not help. Look for a web page that describes the file instead.',
  fetch_content_not_readable: 'Retrying will not help. Try a different page.',
  spreadsheet_path_not_xlsx: 'Change the file name to end in .xlsx and try again.',
  spreadsheet_too_large: null,
  spreadsheet_author_failed:
    'The same rows will most likely fail again. Check the formulas and cell values, change what looks wrong and try again; if it still fails, tell the person.',
  spreadsheet_layout_invalid:
    "Make every style index, column width and frozen pane fit that sheet's rows and columns, then try again.",
  spreadsheet_epoch_unsupported: 'Leave date1904 out and try again.',
  document_path_extension_mismatch:
    'Change the file name to end in the extension this tool writes, then try again.',
  document_too_large: null,
  document_author_failed:
    'The same blocks will most likely fail again. Simplify them (shorter tables, plainer text) and try again; if it still fails, tell the person.',
  spreadsheet_sheets_ambiguous: null,
  tool_input_invalid: null,
  tool_input_not_json: null,
  tool_unknown: null,
  document_unreadable:
    'Retrying will not help. Tell the person, and ask for a copy that opens without a password.',
  document_too_large_to_read:
    'Retrying will not help. Ask the person for a smaller copy, or tell them it is too large.',
  tool_failed:
    'Nothing shows the call itself was wrong. Try it once more; if it fails again, take a different route to the same result, then tell the person what did not work. Ask only if no other route is left.',
} as const satisfies Record<SafeToolErrorReason, string | null>;

/** Canonical `code` + `message` → catalog reason. Each pair is unique (protocol test). */
const REASON_BY_PAIR: ReadonlyMap<string, SafeToolErrorReason> = new Map(
  (Object.keys(SAFE_TOOL_ERROR_DEFINITIONS) as SafeToolErrorReason[]).map((reason) => {
    const { code, message } = SAFE_TOOL_ERROR_DEFINITIONS[reason];
    return [`${code}\u0000${message}`, reason];
  })
);

/**
 * The next step for a tool result that failed with a canonical authored error,
 * or null when the value is not one or its message already says what to do.
 */
export function nextStepForToolFailure(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as { readonly ok?: unknown; readonly error?: unknown };
  if (record.ok !== false) return null;
  const error = readSafeToolError(record.error);
  if (error === null) return null;
  const reason = REASON_BY_PAIR.get(`${error.code}\u0000${error.message}`);
  return reason === undefined ? null : NEXT_STEPS[reason];
}
