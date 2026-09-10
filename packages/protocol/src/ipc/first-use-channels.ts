import { firstUseMutationSchema, firstUseStateSchema } from '../entities/first-use.js';
import { defineChannel } from './channel.js';
export const firstUseChannels = {
  update: defineChannel({ request: firstUseMutationSchema, response: firstUseStateSchema }),
} as const;
export function withFirstUseChannels<Map extends object>(
  base: Map
): Map & { readonly firstUse: typeof firstUseChannels } {
  return { ...base, firstUse: firstUseChannels };
}
