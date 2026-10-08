import { z } from 'zod';
import {
  setAgentSkillAttachmentRequestSchema,
  setSkillEnabledRequestSchema,
  skillSettingsSchema,
} from '../entities/index.js';
import { verifiedSkillSchema } from '../entities/skill-definition.js';
import { publicResponseSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { requestCap } from './channel-schemas.js';

const installedSetResponse = publicResponseSchema(z.array(verifiedSkillSchema));

/**
 * Durable skill decisions (QA 2026-08-04 #6). The skill details switch
 * ("Enabled for all agents") is the GLOBAL availability of a skill; the agent
 * Skills switch is that agent's PER-AGENT attachment of an available skill. Both
 * surfaces read these channels instead of component-local state, and every
 * write terminates in the utility's skill-settings store — main only
 * proxies (ADDENDUM #7). Writes answer with the full updated decision set
 * so every open surface reconciles from one authoritative response.
 */
const skillsChannelDefinitions = {
  list: defineChannel({
    request: z.undefined(),
    response: installedSetResponse,
  }),
  install: defineChannel({
    request: z.object({}).strict(),
    response: installedSetResponse,
  }),
  remove: defineChannel({
    request: requestCap(
      z.object({ id: z.string().regex(/^pack:[a-z0-9]+(?:-[a-z0-9]+)*$/u) }).strict(),
      'Remove-skill request'
    ),
    response: installedSetResponse,
  }),
  getSettings: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(skillSettingsSchema),
  }),
  setSkillEnabled: defineChannel({
    request: requestCap(setSkillEnabledRequestSchema, 'Set-skill-enabled request'),
    response: publicResponseSchema(z.object({ settings: skillSettingsSchema }).strict()),
  }),
  setAgentAttachment: defineChannel({
    request: requestCap(setAgentSkillAttachmentRequestSchema, 'Set-agent-skill-attachment request'),
    response: publicResponseSchema(z.object({ settings: skillSettingsSchema }).strict()),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const skillsChannels: Readonly<typeof skillsChannelDefinitions> = skillsChannelDefinitions;
