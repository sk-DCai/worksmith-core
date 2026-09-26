// The permission key an agent changing its own profile is judged under (L7-5).
//
// Its own key, not a borrowed one: renaming yourself names no path, program,
// app, page or peer, so no rule written about those should decide it. It ASKS
// by default (default-rules.ts): the person sees the before and after, and
// Full access broadens it like the other actions an agent takes on the
// person's behalf. It is never rememberable (approval-grant.ts): no durable
// grant category describes "may rename itself".

/** The permission key a self-configuration is judged under. */
export type AgentConfigPermissionKey = 'agent.configure';

/** The one key in {@link AgentConfigPermissionKey}, as a value. */
export const AGENT_CONFIGURE_PERMISSION_KEY: AgentConfigPermissionKey = 'agent.configure';

/** The tool id the model calls and every registration site keys on. */
export const CONFIGURE_SELF_TOOL_NAME = 'configure_self';

/**
 * The permission target every call carries: the agent itself. Structural, like
 * `notify:user`, so no folder-grant pattern (an absolute path) can ever match it.
 */
export const CONFIGURE_SELF_TARGET = 'agent:self';
