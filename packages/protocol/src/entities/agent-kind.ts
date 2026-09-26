import { z } from 'zod';
import { runtimeModelIdSchema } from '../runtime/provider-descriptor.js';
import {
  agentDescriptionSchema,
  agentNameSchema,
  agentPersonaSchema,
  approvalPostureSchema,
  modelEffortSchema,
} from './agent.js';
import { APP_LIMITS } from './apps.js';
import { skillDefinitionSchema } from './skill-definition.js';

/** One safe filesystem component, also used as the kind's stable file stem. */
const kindSlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

const toolkitSlugSchema = z
  .string()
  .min(1)
  .max(APP_LIMITS.slugCharacters)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);

/** Data only: parsing a kind never attaches skills or grants machine/app access. */
export const agentKindSchema = z
  .object({
    id: kindSlugSchema,
    name: agentNameSchema,
    description: agentDescriptionSchema,
    skills: z
      .array(skillDefinitionSchema.shape.id.max(128))
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate skill ID'),
    instructions: agentPersonaSchema,
    folder: z.union([z.literal('ask'), kindSlugSchema]),
    model: z
      .object({
        /** Provider-neutral kind choice; the applier selects a connected source. */
        modelId: runtimeModelIdSchema,
        effort: modelEffortSchema,
      })
      .strict(),
    proposedPosture: approvalPostureSchema,
    apps: z
      .array(toolkitSlugSchema)
      .max(APP_LIMITS.toolkits)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate toolkit slug'),
  })
  .strict();

export type AgentKind = z.infer<typeof agentKindSchema>;
