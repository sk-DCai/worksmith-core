// The permission key an agent changing its own profile is judged under (L7-5).
//
// Its own key, not a borrowed one: renaming yourself names no path, program,
// app, page or peer, so no rule written about those should decide it. It ASKS
// by default (default-rules.ts): the person sees the before and after, and
// Full access broadens it like the other actions an agent takes on the
// person's behalf. It is never rememberable (approval-grant.ts): no durable
// grant category describes "may rename itself".

/**
 * The keys a self-configuration is judged under: `agent.configure` for a new
 * name or description, and `agent.configure.persona` for any call that rewrites
 * the agent's instructions (CL-577). Instructions steer every later run, so a
 * prompt-injected agent rewriting them would persist the injection; that key
 * ALWAYS asks, Full access included, and is never rememberable either.
 */
export type AgentConfigPermissionKey = 'agent.configure' | 'agent.configure.persona';

export const AGENT_CONFIGURE_PERMISSION_KEY: AgentConfigPermissionKey = 'agent.configure';
export const AGENT_CONFIGURE_PERSONA_PERMISSION_KEY: AgentConfigPermissionKey =
  'agent.configure.persona';

/** The tool id the model calls and every registration site keys on. */
export const CONFIGURE_SELF_TOOL_NAME = 'configure_self';

/**
 * The permission target every call carries: the agent itself. Structural, like
 * `notify:user`, so no folder-grant pattern (an absolute path) can ever match it.
 */
export const CONFIGURE_SELF_TARGET = 'agent:self';
