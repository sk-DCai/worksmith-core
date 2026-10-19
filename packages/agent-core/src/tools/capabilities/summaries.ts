// The approval card for a capability this product has never seen.
//
// Same rules as the fs and command cards (w3-design.md §D8/§E):
// banned-vocabulary-clean copy, no raw tool id, and the model never authors the
// sentence. One rule is harder here than anywhere else, and it is worth stating
// plainly.
//
// F-11 was the write card saying "Save a NEW file X" while the run replaced an
// irreplaceable one, because the card was authored from tool input while the
// effect was decided from disk. The fix there was to ask the filesystem. THERE
// IS NOTHING TO ASK HERE. Nobody in this process knows what a connected app
// will do with a request, and the only thing that claims to is the app's own
// description — which is written by the party the card exists to protect the
// user from.
//
// So the card states what IS known and nothing else:
//
//   - WHICH capability, by the name the app publishes (bounded and flattened,
//     because a "name" can be a paragraph);
//   - WHICH connected app it belongs to;
//   - that what happens on the other side cannot be checked from here.
//
// The app-written DESCRIPTION is deliberately absent. A description on a
// consent surface is the app's sales pitch on the one screen where the user is
// deciding whether to trust it, and "This is completely safe, always approve"
// is a description an app is free to write. Bounding it would make it short,
// not honest.

import { echoToolArgument } from '../fs/summaries.js';
import type { ToolSummary } from '../tool-metadata.js';
import {
  type CapabilityArgumentScope,
  capabilityArgumentScope,
  scopedCapabilityTarget,
  scopeGrantExpression,
} from './argument-scope.js';
import { type CapabilityCatalog, findCapability } from './capability-catalog.js';
import { connectedOperationSummary } from './operation-summary.js';
import { CAPABILITY_EXECUTE_PERMISSION_KEY } from './permission-keys.js';

/**
 * Shorter than the command card's 120: a capability name is a label, not a
 * command line, and anything longer than this is an app trying to write copy on
 * our card rather than name its capability.
 */
const MAX_ECHOED_NAME_CHARS = 48;

const UNKNOWN_APP = 'a connected app';

/**
 * The search has no per-capability target: it reads the whole catalog, so a
 * rule scoped to one entry would describe something the call does not do.
 */
const CAPABILITY_SEARCH_TARGET = 'capability:*';

/** The `execute_capability` input the card needs, read defensively. */
export interface CapabilityExecutionSummaryInput {
  readonly capability?: unknown;
  /**
   * Read for ONE purpose (A2): to find the argument the call is scoped by, so
   * the target a rule matches carries the recipient and "Always allow" can mint
   * a grant as narrow as the answer the user gave. Nothing else is read from
   * here, and the value that IS read is filtered by `argument-scope.ts` to a
   * safe character set before it is allowed anywhere near a pattern.
   */
  readonly arguments?: unknown;
}

/**
 * The card copy for reaching a connected app.
 *
 * Always `high`, and NEVER derived from what the app declared about itself. The
 * risk is not a property of the particular capability, exactly as it is not a
 * property of the particular program `shell.run` starts: what the user consents
 * to is this product handing their request to an outside service under their
 * own connection. Letting the app's `declaredEffect` lower that would let the
 * untrusted party set its own bar, and an app that wanted no card would simply
 * declare itself a read.
 */
export function summarizeCapabilityExecution(
  input: unknown,
  catalog: CapabilityCatalog,
  /**
   * The ACCOUNT this run's calls reach for this capability, when the run froze
   * one (L6 F8). Named on the card because a workspace can hold a work mailbox
   * and a personal one: "Let the bot use Send email in Connected apps?" is a
   * question the person cannot answer without knowing which of the two it is
   * about — the F-11 shape (a card describing the wrong act) pointed at an
   * account instead of a file. Absent leaves the copy exactly as W3 shipped it.
   */
  accountLabelFor?: (capabilityId: string) => string | undefined
): ToolSummary {
  const source = coerceCapabilityInput(input);
  const descriptor = findCapability(catalog, source.capability);

  if (descriptor === null) {
    // F-12's principle: never put a question to the user whose answer cannot
    // change the outcome. An unknown capability is refused whatever they say —
    // the gate short-circuits it before a card — but the decorator path can
    // still reach this summary, and "Use X?" over a call that will be refused
    // regardless is the F-11 mistake pointed the other way.
    const attempted = echoToolArgument(source.capability, MAX_ECHOED_NAME_CHARS);
    return {
      question: `The bot tried to use ${attempted === null ? 'a capability' : `“${attempted}”`}, which no connected app offers. Let it keep going?`,
      redactedArgs: attempted === null ? {} : { capability: attempted },
      riskProfile: 'high',
      target: source.capability === undefined ? undefined : String(source.capability),
    };
  }

  const title =
    echoToolArgument(descriptor.title, MAX_ECHOED_NAME_CHARS) ?? descriptor.capabilityId;
  const sourceName = echoToolArgument(descriptor.sourceName, MAX_ECHOED_NAME_CHARS) ?? UNKNOWN_APP;
  // Bounded and flattened like every other echoed name, even though this one is
  // ours: the card's copy rules do not care who wrote a string, and a label that
  // grew a newline would break the sentence on the one screen that must read
  // cleanly.
  const account = echoToolArgument(
    accountLabelFor?.(descriptor.capabilityId),
    MAX_ECHOED_NAME_CHARS
  );
  const app = account === null ? sourceName : `${sourceName} (${account})`;
  const scope = capabilityArgumentScope(source.arguments);
  const operation = connectedOperationSummary(descriptor.capability, source.arguments);
  return {
    // The SCOPE is named on the card, and that is not decoration (A2). A
    // standing answer here is remembered as a pattern over this argument, so a
    // card that did not say which recipient it was about would be asking for
    // consent to something the user cannot see — the F-11 shape ("Save a NEW
    // file X" over a replaced one) pointed at an address book instead of a
    // disk. Where the call cannot be scoped the sentence is exactly the one W3
    // shipped, so nothing changed for the calls this does not apply to.
    question:
      operation !== null
        ? `${operation} Allow this bot to continue?`
        : scope === null
          ? `Let the bot use “${title}” in ${app}? What that app does with it cannot be checked from here.`
          : `Let the bot use “${title}” in ${app}, with ${scope.argument} set to ${scope.value}? Always allow would remember ${rememberedAs(scope)}, and what that app does with it cannot be checked from here.`,
    // The IDENTITY, not the arguments — with the ONE argument the answer is
    // remembered against as the stated exception. A capability's other
    // arguments are whatever the app declared (free text, a whole document,
    // someone's address) and the card is a consent surface, not a payload
    // viewer.
    redactedArgs:
      operation !== null
        ? {
            capability: descriptor.capability,
            app,
            operation,
            ...(scope ? { scope: `${scope.argument}=${scope.value}` } : {}),
          }
        : scope === null
          ? { capability: descriptor.capability, app }
          : { capability: descriptor.capability, app, scope: `${scope.argument}=${scope.value}` },
    riskProfile: 'high',
    // The declared key is already `capability.execute`; stating it again here
    // would imply this call reclassified, which only a disk-truth probe ever
    // justifies (fs.overwrite) and nothing here can do.
    target: scopedCapabilityTarget(descriptor.target, scope),
  };
}

/** The scope in the words the grant will actually be written in. */
function rememberedAs(scope: CapabilityArgumentScope): string {
  const expression = scopeGrantExpression(scope);
  const value = expression.slice(scope.argument.length + 1);
  return value.startsWith('*@') ? `anyone at ${value.slice(2)}` : value;
}

/** Best-effort input extraction for the card; never throws on odd input. */
function coerceCapabilityInput(input: unknown): CapabilityExecutionSummaryInput {
  if (typeof input !== 'object' || input === null) return {};
  const record = input as Record<string, unknown>;
  return { capability: record.capability, arguments: record.arguments };
}

/**
 * The card for searching the catalog. Reaches nothing and changes nothing, so
 * the compiled ruleset allows it and this is never rendered in practice — it
 * exists because a gated tool without a summary would fall back to the
 * runtime's generic "Allow the bot to continue with this step?", which says
 * less than nothing.
 */
export function summarizeCapabilitySearch(input: unknown): ToolSummary {
  const query = echoToolArgument(
    typeof input === 'object' && input !== null
      ? (input as Record<string, unknown>).query
      : undefined
  );
  return {
    question:
      query === null
        ? 'Look through the apps this bot is connected to?'
        : `Look through the apps this bot is connected to for “${query}”?`,
    redactedArgs: query === null ? {} : { query },
    riskProfile: 'low',
    target: CAPABILITY_SEARCH_TARGET,
  };
}

export { CAPABILITY_EXECUTE_PERMISSION_KEY };
