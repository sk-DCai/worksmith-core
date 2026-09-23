import { z } from 'zod';
import { projectSchema, scheduleDefSchema, taskSchema } from '../entities/index.js';
import { publicResponseSchema, runtimeIdSchema } from '../runtime/index.js';
import { defineChannel } from './channel.js';
import { responseCap } from './channel-schemas.js';

/** Data-access surface, owned by the agent process (ARCHITECTURE.md §11). */
const storeChannelDefinitions = {
  listProjects: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(
      z.object({ projects: z.array(projectSchema).max(1_000) }).strict()
    ),
  }),
  listTasks: defineChannel({
    request: z.object({ projectId: runtimeIdSchema.nullable() }).strict(),
    response: responseCap(z.array(taskSchema).max(1_000), 'Task-list response'),
  }),
  listSchedules: defineChannel({
    request: z.undefined(),
    response: responseCap(z.array(scheduleDefSchema).max(1_000), 'Schedule-list response'),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const storeChannels: Readonly<typeof storeChannelDefinitions> = storeChannelDefinitions;
