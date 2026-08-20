import { z } from 'zod';
import {
  setWorkspaceSuspensionRequestSchema,
  spendStatusSchema,
  workspaceSettingsPatchSchema,
  workspaceSettingsSchema,
  workspaceSuspensionsSchema,
} from '../entities/index.js';
import { publicResponseSchema, RUNTIME_LIMITS, withSerializedByteCap } from '../runtime/index.js';
import { defineChannel } from './channel.js';

/**
 * The `workspace` namespace — the one workspace singleton, its rolling spend
 * window, and its suspension set, on the wire (implementation plan §4.3, §3.2-1
 * as amended by §10.2, §7 W0b item 6).
 *
 * Declared as its own module rather than inline in `channel-map.ts` for the
 * ordinary reason: that file is already 1,000 lines and on the line-ceiling
 * grandfather list, so a namespace that will keep growing through W4 and W9
 * belongs where it can grow.
 *
 * READ/WRITE SPLIT. `getSettings` and `patchSettings` carry the singleton;
 * `getSpendStatus` is a derived read model (never writable — a spend total the
 * renderer could set is not a ceiling); `listSuspensions` and `setSuspension`
 * carry the reason SET, one reason per write, because a whole-set write is how
 * clearing a manual stop silently clears a tripped cap too.
 *
 * EVERY response is the `{ok}` envelope, reads included. These routes terminate
 * in the utility process, so "the store is not reachable" is an ordinary answer
 * here rather than an exceptional one — and a read that can only ever resolve or
 * throw forces its caller to tell a transport failure apart from a refusal by
 * catching, which is how a settings page ends up showing a blank card instead of
 * a reason.
 */

const requestCap = <Schema extends z.ZodTypeAny>(schema: Schema, label: string) =>
  withSerializedByteCap(schema, RUNTIME_LIMITS.requestBytes, label);

export const workspaceChannels = {
  getSettings: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ settings: workspaceSettingsSchema }).strict()),
  }),
  /**
   * A partial write guarded by the version the caller read. An ABSENT key leaves
   * the field alone and an explicit `null` clears it, so a settings page that
   * only edits the ceiling cannot blank the relay endpoint on the way past.
   */
  patchSettings: defineChannel({
    request: requestCap(
      z
        .object({
          patch: workspaceSettingsPatchSchema,
          expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
      'Workspace-settings patch request'
    ),
    response: publicResponseSchema(z.object({ settings: workspaceSettingsSchema }).strict()),
  }),
  /**
   * The rolling window against its ceiling, plus the suspension state that
   * decides admission. One read, because two surfaces deriving "are we capped?"
   * from different halves is how they end up disagreeing.
   */
  getSpendStatus: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ status: spendStatusSchema }).strict()),
  }),
  listSuspensions: defineChannel({
    request: z.undefined(),
    response: publicResponseSchema(z.object({ suspensions: workspaceSuspensionsSchema }).strict()),
  }),
  /**
   * Engage or clear exactly ONE reason. The response returns the whole resulting
   * set: a caller that clears `estop_manual` while `spend_cap` is still engaged
   * has to see that the workspace is still stopped, or it will report success
   * and leave the user staring at work that does not start.
   */
  setSuspension: defineChannel({
    request: requestCap(setWorkspaceSuspensionRequestSchema, 'Set-suspension request'),
    response: publicResponseSchema(z.object({ suspensions: workspaceSuspensionsSchema }).strict()),
  }),
} as const;
