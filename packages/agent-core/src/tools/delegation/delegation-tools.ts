import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { echoToolArgument } from '../fs/summaries.js';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { DelegationParentIdentity, DurableDelegationPort } from './delegation-port.js';
import {
  DELEGATION_PERMISSION_KEY,
  DELEGATION_PERMISSION_TARGET,
  DURABLE_DELEGATION_TOOL_NAME,
} from './permission-keys.js';

const delegationInputSchema = z
  .object({
    brief: z.string().trim().min(1).max(8_000),
    expectedOutput: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

export interface DurableDelegationToolContext {
  readonly port: DurableDelegationPort;
  /** Trusted live identity; null refuses rather than accepting model-supplied IDs. */
  readonly parent: () => DelegationParentIdentity | null;
  readonly deliveryScope: () => string | null;
}

const noteForRefusal = {
  unavailable:
    'The child task could not be queued right now. No child result exists; continue this task without waiting for one.',
  conflict:
    'This tool call conflicts with child work already reserved by this run. Nothing new was queued.',
  limit_reached: 'This run has already created its one allowed child task. Nothing new was queued.',
} as const;

export function buildDurableDelegationTools(ctx: DurableDelegationToolContext): ToolSet {
  const definition = tool({
    description:
      'Start one task agent for substantial independent work while you keep answering this chat. It uses this same agent, with its own context and up to 150 steps. The child runs asynchronously through normal task, approval, transcript, evidence, and artifact handling. This returns only a queued task handle; it never waits for or returns the child result. A run may create at most one child, and a child cannot create another child.',
    inputSchema: delegationInputSchema,
    async execute(input, execution) {
      const parent = ctx.parent();
      const scope = ctx.deliveryScope();
      if (parent === null || scope === null) {
        return {
          ok: false as const,
          queued: false as const,
          refusal: 'unavailable' as const,
          note: noteForRefusal.unavailable,
        };
      }
      const outcome = await ctx.port.enqueue({
        delegationKey: `${scope}\0${execution.toolCallId}`,
        parent,
        toolCallId: execution.toolCallId,
        instructions: input.brief,
        expectedOutput: input.expectedOutput ?? null,
      });
      if (!outcome.queued) {
        return {
          ok: false as const,
          queued: false as const,
          refusal: outcome.refusal,
          note: noteForRefusal[outcome.refusal],
        };
      }
      return {
        ok: true as const,
        queued: true as const,
        taskId: outcome.taskId,
        runId: outcome.runId,
        note: 'The child task is queued and visible as separate delegated work. Its result is not returned to this tool call; do not wait for it here.',
      };
    },
  });

  return {
    [DURABLE_DELEGATION_TOOL_NAME]: attachGatedToolMetadata(definition, {
      permissionKey: DELEGATION_PERMISSION_KEY,
      riskProfile: 'medium',
      targetKind: 'capability',
      summarize: (input) => {
        const parsed = delegationInputSchema.safeParse(input);
        // The instructions ARE the consent subject (like shell's command), so
        // the card shows them — bounded and flattened to one line through the
        // same echo every other producer uses, never a raw slice: a newline or
        // an injection-shaped "SYSTEM:" paragraph renders as inert text on the
        // card, not as a second app-voice line. Keyed `task`, not
        // `instructions`, so model copy can never share a key with the
        // app-authored `instructions: 'rewritten (not shown on cards)'` line
        // the schedule cards carry.
        const preview =
          (parsed.success ? echoToolArgument(parsed.data.brief, 160) : null) ?? 'Delegated work';
        return {
          question: 'Allow the agent to start a task agent?',
          redactedArgs: { task: preview },
          riskProfile: 'medium',
          target: DELEGATION_PERMISSION_TARGET,
        };
      },
    }),
  };
}
