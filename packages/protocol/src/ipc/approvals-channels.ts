import { z } from 'zod';
import { approvalInboxItemSchema } from '../entities/index.js';
import { defineChannel } from './channel.js';
import { responseCap } from './channel-schemas.js';

/**
 * The Home "Needs your decision" inbox (W3 §D2). Additive to the per-run
 * `agent.listApprovals` channel (which task-view still uses, ADDENDUM #5). Its
 * handler routes main → supervisor `approval.list-inbox` → utility store; main
 * never opens SQLite (ADDENDUM #7). Handlers land in a later slice.
 */
const approvalsChannelDefinitions = {
  listInbox: defineChannel({
    request: z.undefined(),
    response: responseCap(
      z.object({ items: z.array(approvalInboxItemSchema).max(256) }).strict(),
      'Approval-inbox response'
    ),
  }),
} as const;

// Name the domain so declaration emit references it instead of expanding every schema.
export const approvalsChannels: Readonly<typeof approvalsChannelDefinitions> =
  approvalsChannelDefinitions;
