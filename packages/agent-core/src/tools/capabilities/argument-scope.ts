// ARGUMENT-SCOPED capability targets (plan A2, §7 W4/W5's `{tool, argPredicate}`).
//
// THE PROBLEM, quoted from the protocol's own grant entity: "a capability target
// carries no arguments. 'Always allow Linear: create issue' would therefore also
// mean 'with any arguments', and the arguments are the whole difference between
// reading one issue and closing every issue in a project." That sentence is why
// `capability.execute` sat on `NON_GRANTABLE_PERMISSION_KEYS` and why the
// three-button card lost its third button on the surface where standing consent
// matters most.
//
// THE FIX IS NOT TO HIDE THE BUTTON — the user's 2026-08-19 call, and D5 lists
// hiding it under *Rejected*. It is to make the target CARRY the one argument
// that matters, so a pattern over targets becomes a pattern over arguments and
// the grant the card mints is as narrow as the answer the user gave:
//
//     target   capability:composio/GMAIL_SEND_EMAIL#to=alice@acme.com
//     rule     capability:composio/GMAIL_SEND_EMAIL#to=*@acme.com     allow
//     rule     capability:composio/GMAIL_SEND_EMAIL#**                deny
//
// and the engine enforces "never email outside the company, except my team"
// with two rules and no new matcher: `#` is a boundary the way `/` is, the
// broad rule spends a `**` and the exception spells a domain, so the exception
// is strictly more specific and specificity picks it.
//
// THREE THINGS ARE DELIBERATELY CONSERVATIVE, and each is the safe direction:
//
//  1. THE ARGUMENT NAMES ARE OURS, not the app's. A connected app is the party
//     the card protects the user from, so it does not get to say which of its
//     arguments is the one that matters — that would let an app name a field
//     nobody scopes on and slip its recipient past every rule. The list below is
//     product-authored and short.
//  2. AN UNSCOPEABLE CALL IS UNSCOPED, never approximated. Several recipients,
//     an odd type, a value with a character that could confuse a pattern — all
//     of them yield NO suffix, so the call is judged by the broad rule and a
//     narrow allow cannot reach it. Scoping to the first of three recipients
//     would let `[ok@team, exfil@evil]` ride a `#to=*@team` grant, which is the
//     exact failure this whole mechanism exists to prevent.
//  3. THE GRANT PATTERN IS DERIVED HERE TOO. The card and the compiler must
//     spell one string; deriving it twice is how a `deny` becomes a card the
//     user can click through.

import { capabilityTarget } from './permission-keys.js';

/**
 * The boundary between a capability and the argument it is scoped by.
 *
 * `#` and not `/`: a capability id already contains `/` (`<app>/<capability>`),
 * so reusing it would make `capability:composio/A/B` ambiguous between a
 * two-level id and a scoped one. `#` appears in no slug this product admits and
 * is refused inside a scope value below, so the split is unambiguous in both
 * directions.
 */
export const CAPABILITY_SCOPE_SEPARATOR = '#';

/**
 * The pattern that covers a capability AT ANY SCOPE. It spends a `**` because a
 * scope value may contain `/` (a repository is `owner/name`) and a `*` would
 * stop at it — a broad rule that silently failed to match half the calls it was
 * written for is worse than no broad rule.
 */
export const CAPABILITY_ANY_SCOPE_SUFFIX = `${CAPABILITY_SCOPE_SEPARATOR}**`;

/**
 * Argument names this product will scope an outbound call by, in priority
 * order. First one present on the call wins, so the order is the policy: a
 * recipient outranks a channel outranks a repository, because that is the order
 * in which "who is this leaving to?" gets less specific.
 */
export const SCOPED_ARGUMENT_NAMES: readonly string[] = [
  'to',
  'to_email',
  'recipient',
  'recipient_email',
  'recipients',
  'channel',
  'channel_id',
  'chat_id',
  'repo',
  'repository',
];

/** Longest scope value kept; anything longer is treated as unscopeable. */
export const MAX_SCOPE_VALUE_CHARS = 128;

/**
 * Characters a scope value may contain. Everything an address, a channel or a
 * repository is spelled with, and nothing that could be read as pattern syntax
 * (`*`), as the scope boundary (`#`), or as whitespace/control. A value outside
 * this set makes the call UNSCOPED rather than sanitized — rewriting a value
 * would produce a scope that names something the user never saw.
 */
const SAFE_SCOPE_VALUE = /^[A-Za-z0-9@._+:/-]+$/;

/** One call's argument scope: the argument that was scoped on and its value. */
export interface CapabilityArgumentScope {
  readonly argument: string;
  readonly value: string;
}

/**
 * The scope for one `execute_capability` call, or null when the call cannot be
 * scoped (no listed argument present, several recipients, an unusable value).
 */
export function capabilityArgumentScope(args: unknown): CapabilityArgumentScope | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const argument of SCOPED_ARGUMENT_NAMES) {
    if (!(argument in record)) continue;
    const value = singleValueOf(record[argument]);
    if (value === null) return null;
    return { argument, value };
  }
  return null;
}

/**
 * One usable value, or null. An array of exactly one element is that element —
 * `to: ['alice@acme.com']` is one recipient however the app spells it — and an
 * array of any other length is refused, because there is no honest single scope
 * for a call that leaves to several places.
 */
function singleValueOf(raw: unknown): string | null {
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : null) : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > MAX_SCOPE_VALUE_CHARS) return null;
  return SAFE_SCOPE_VALUE.test(trimmed) ? trimmed : null;
}

/** `to=alice@acme.com` — the suffix body, shared by targets and patterns. */
export function scopeExpression(scope: CapabilityArgumentScope): string {
  return `${scope.argument}=${scope.value}`;
}

/**
 * The target one capability call is judged under. With no scope this is exactly
 * the string W3 shipped, so every existing rule keeps matching every call it
 * matched before.
 */
export function scopedCapabilityTarget(
  base: string,
  scope: CapabilityArgumentScope | null
): string {
  return scope === null ? base : `${base}${CAPABILITY_SCOPE_SEPARATOR}${scopeExpression(scope)}`;
}

/** The scoped target for a `<source>/<capability>` pair. */
export function scopedCapabilityTargetFor(
  sourceId: string,
  capabilityId: string,
  scope: CapabilityArgumentScope | null
): string {
  return scopedCapabilityTarget(capabilityTarget(sourceId, capabilityId), scope);
}

/**
 * The PATTERN a standing grant minted from this call should carry.
 *
 * An email is generalized to its domain — "always allow" answered on a mail to
 * one colleague means the team, which is the unit A2 names ("recipient domain")
 * and the unit a person can actually hold an opinion about. Anything else stays
 * EXACT: a channel id, a repository or a phone number generalize to nothing
 * useful, and inventing a wildcard for them would widen a grant past the answer
 * that was given.
 */
export function scopeGrantExpression(scope: CapabilityArgumentScope): string {
  const at = scope.value.lastIndexOf('@');
  const domain = at === -1 ? null : scope.value.slice(at + 1);
  return domain === null || domain.length === 0
    ? scopeExpression(scope)
    : `${scope.argument}=*@${domain}`;
}

/**
 * Read a scope expression back into its two halves, or null when the string is
 * not one this module would have written.
 *
 * Re-validated rather than trusted, even though the only writer is
 * {@link capabilityArgumentScope}: the round trip goes through a durable row and
 * a crash-recovery path, and the value comes back out to be spliced into a
 * PATTERN. A validator on the way out costs nothing and closes the gap where a
 * hand-edited database could put a `*` into a scope the user never widened.
 */
export function parseScopeExpression(expression: string): CapabilityArgumentScope | null {
  const at = expression.indexOf('=');
  if (at <= 0) return null;
  const argument = expression.slice(0, at);
  const value = expression.slice(at + 1);
  if (!SCOPED_ARGUMENT_NAMES.includes(argument)) return null;
  if (value.length === 0 || value.length > MAX_SCOPE_VALUE_CHARS) return null;
  return SAFE_SCOPE_VALUE.test(value) ? { argument, value } : null;
}

/** The whole grant pattern: the capability, then the generalized scope. */
export function scopedCapabilityGrantPattern(base: string, scope: CapabilityArgumentScope): string {
  return `${base}${CAPABILITY_SCOPE_SEPARATOR}${scopeGrantExpression(scope)}`;
}

/**
 * Split a (possibly scoped) target back into its capability and its scope
 * expression. Used where a durable row carries the target and the reader needs
 * the capability half — a Log row, a rules chip, the mint path after a restart.
 */
export function splitScopedTarget(target: string): {
  readonly base: string;
  readonly scope: string | null;
} {
  const at = target.indexOf(CAPABILITY_SCOPE_SEPARATOR);
  if (at === -1) return { base: target, scope: null };
  const scope = target.slice(at + CAPABILITY_SCOPE_SEPARATOR.length);
  return { base: target.slice(0, at), scope: scope.length === 0 ? null : scope };
}
