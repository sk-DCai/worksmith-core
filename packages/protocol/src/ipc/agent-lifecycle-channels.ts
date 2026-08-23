import { z } from 'zod';
import { agentSchema } from '../entities/index.js';
import {
  publicResponseSchema,
  RUNTIME_LIMITS,
  runtimeIdSchema,
  withSerializedByteCap,
} from '../runtime/index.js';
import { defineChannel } from './channel.js';

export const agentLifecycleChannels = {
  archive: defineChannel({
    request: withSerializedByteCap(
      z.object({ agentId: runtimeIdSchema }).strict(),
      RUNTIME_LIMITS.requestBytes,
      'Agent-archive request'
    ),
    response: publicResponseSchema(z.object({ agent: agentSchema }).strict()),
  }),
} as const;
