import { z } from 'zod';
import {
  AGENT_ACTIVITY_LIMITS,
  agentActivityPageSchema,
  agentCreateRequestSchema,
  agentPatchSchema,
  agentSchema,
  onboardingActionRequestSchema,
  onboardingActionResultSchema,
} from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { agentLifecycleChannels } from './agent-lifecycle-channels.js';
import { defineChannel } from './channel.js';
import { requestCap, responseCap } from './channel-schemas.js';

/**
 * The agents roster (W5 A1). Every channel reads or writes the agents table
 * through the utility (the single writer); main only proxies (ADDENDUM #7).
 * `create` and `update` carry only the mutable fields under tight bounds — the
 * server owns the id and the createdAt/updatedAt timestamps, so a caller can
 * neither claim an identity nor forge provenance. `update` is also how
 * pause/resume travels (a `paused` patch). Handlers land in a later slice.
 */
const agentsChannelDefinitions = {
  ...agentLifecycleChannels,
  list: defineChannel({
    request: z.undefined(),
    response: responseCap(z.array(agentSchema).max(1_000), 'Agent-list response'),
  }),
  get: defineChannel({
    request: requestCap(z.object({ agentId: runtimeIdSchema }).strict(), 'Agent-get request'),
    response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
  }),
  create: defineChannel({
    request: requestCap(agentCreateRequestSchema, 'Agent-create request'),
    response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
  }),
  update: defineChannel({
    request: requestCap(
      z.object({ agentId: runtimeIdSchema, patch: agentPatchSchema }).strict(),
      'Agent-update request'
    ),
    response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
  }),
  /**
   * The Log chip (D-A8, narrowed). One agent's activity, newest first, merged
   * from the four durable sources that already record it — footprints,
   * approval requests, assistant messages and runs. Read-only: everything the
   * Log can act on (Approve/Deny on a held row) travels on the approval
   * channels that already exist.
   */
  listActivity: defineChannel({
    request: requestCap(
      z
        .object({
          agentId: runtimeIdSchema,
          limit: z
            .number()
            .int()
            .min(1)
            .max(AGENT_ACTIVITY_LIMITS.entries)
            .default(AGENT_ACTIVITY_LIMITS.defaultLimit),
        })
        .strict(),
      'Agent-activity request'
    ),
    response: publicResponseSchema(agentActivityPageSchema),
  }),
  /**
   * L7-2 (ruling D1): one click on a set-up card Worksmith itself drew. The
   * utility runs the action's trusted writer only on that agent's open card,
   * once, and answers with a plain outcome (a refusal is not an error).
   */
  onboardingAction: defineChannel({
    request: requestCap(onboardingActionRequestSchema, 'Onboarding-action request'),
    response: publicResponseSchema(onboardingActionResultSchema),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const agentsChannels: Readonly<typeof agentsChannelDefinitions> = agentsChannelDefinitions;
