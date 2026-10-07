// `notify_user` — the tool that lets an agent tap the user on the shoulder,
// ON PURPOSE, exactly once per thing worth saying.
//
// WHY IT EXISTS. A watcher's whole job is "ping me ONLY when something changed"
// — and until this tool, the agent had no deliberate way to ping at all, while
// every settled run bannered origin-blind. This is the deliberate half of that
// fix (run-notifications.ts carries the suppression half): the agent authors
// ONE short body, main composes the banner under the agent's own name, and a
// click deep-links to the originating task. A ping from a ROUTINE's own run is
// also posted into that routine's chat by the delivery port, because a banner
// the focused user never sees was the whole of what a routine could say.
//
// WHY THE BOUNDS ARE TOOL-SIDE. The permission default is allow (see
// permission-keys.ts — a local banner leaves nothing and starts nothing), so
// the gate is not what keeps this from becoming spam. The tool is: the body is
// normalized and capped at 240 characters (a banner truncates around two lines;
// longer is prose pretending to be a ping), and a run may send at most three —
// the fourth refuses with copy that says where the rest of the words belong.
//
// WHY THE TALLY IS INJECTED. The tool set is rebuilt every turn while a run
// spans many, so a counter closed over here would reset exactly when the model
// gets a fresh chance to ping. The composition owns one tally per gate and
// threads it in, keyed by the trusted runtime run id — the same lifetime split
// that moved read receipts out of the tool set (see RunGateRuntime).

import { type ToolSet, tool } from 'ai';
import { z } from 'zod';
import { attachGatedToolMetadata } from '../tool-metadata.js';
import type { UserNotificationPort } from './notifier-port.js';
import {
  NOTIFY_USER_PERMISSION_KEY,
  NOTIFY_USER_TOOL_NAME,
  USER_NOTIFICATION_LIMITS,
} from './permission-keys.js';
import { summarizeUserNotification } from './summaries.js';

/**
 * One field, deliberately. No `title`: the banner's title is the agent's own
 * display name, stamped by the composition from the run's trusted identity —
 * a model-settable title would let a run banner as someone (or something)
 * else, in the app's own voice. The raw bound is looser than the real 240 so
 * normalization can run first and over-length is refused with honest copy
 * rather than a schema error (see the execute body).
 */
const notifyUserInputSchema = z
  .object({
    body: z.string().min(1).max(USER_NOTIFICATION_LIMITS.inputCharacters),
  })
  .strict();

type NotifyUserInput = z.infer<typeof notifyUserInputSchema>;

/**
 * Per-run send tally, owned by the COMPOSITION (one per gate), injected here.
 * Bounded so a long-lived utility process cannot grow it without limit.
 */
export interface UserNotificationTally {
  count(runId: string): number;
  record(runId: string): void;
}

/** How many runs the tally remembers before forgetting the oldest. */
const TALLY_RUN_LIMIT = 512;

/** A bounded in-memory tally; the cap is per-run, so durability buys nothing. */
export function createUserNotificationTally(): UserNotificationTally {
  const counts = new Map<string, number>();
  return {
    count: (runId) => counts.get(runId) ?? 0,
    record(runId) {
      // Delete-then-set keeps insertion order = recency, so the eviction below
      // drops the longest-idle run rather than an active one.
      const next = (counts.get(runId) ?? 0) + 1;
      counts.delete(runId);
      counts.set(runId, next);
      while (counts.size > TALLY_RUN_LIMIT) {
        const oldest = counts.keys().next().value;
        if (typeof oldest !== 'string') break;
        counts.delete(oldest);
      }
    },
  };
}

/** The run identity the tally and the port are keyed on, resolved from live gate state. */
export interface UserNotifySender {
  readonly agentId: string;
  /**
   * A function, not a value (F-13's shape): the tool set is built once per turn
   * and executes many calls, and a resumed call must be counted against the run
   * it is actually executing under.
   */
  readonly runScope?: () => string | null;
}

/** Runtime-only context threaded into {@link buildUserNotifyTools}. */
export interface UserNotifyToolContext {
  readonly notifier: UserNotificationPort;
  readonly sender: UserNotifySender;
  readonly tally: UserNotificationTally;
}

/**
 * The model-facing description. It states the three things a model would
 * otherwise assume wrongly — that this is a chat surface, that progress
 * deserves a ping, and that it can ping freely — because each wrong assumption
 * costs the user an interruption.
 */
const NOTIFY_USER_DESCRIPTION = `Tell the user ONE short thing, under this agent's name. When this run was started by one of your routines, the message is posted in that routine's chat, where the user finds it whether or not the app is open, and a banner is also shown unless they are already looking at that routine's task. Otherwise it is a banner only, shown while the app is in the background. Use it only when something changed that the user asked to hear about, or when finished work genuinely needs their eyes now — never for progress updates or to repeat what your normal response already says. One plain sentence, at most ${USER_NOTIFICATION_LIMITS.bodyCharacters} characters; no formatting. At most ${USER_NOTIFICATION_LIMITS.callsPerRun} notifications per run — further calls are refused. Nothing found, nothing changed: send no notification at all.`;

/**
 * The sentence the model reads for each refusal. Compile-time constants, and
 * ordinary result fields rather than errors, for the reason the a2a tool
 * states: a refused ping is a normal outcome of a tool that SUCCEEDED at
 * deciding, and `{posted:false}` says so without asking the sanitizer to
 * make an exception.
 */
const REFUSAL_NOTES = {
  empty_body:
    'The notification text was empty once trimmed, so nothing was shown. Write one short sentence stating what changed, or send nothing.',
  body_too_long: `The notification text is longer than ${USER_NOTIFICATION_LIMITS.bodyCharacters} characters, so nothing was shown. Shorten it to one plain sentence stating what changed and try once more.`,
  limit_reached: `This run has already sent its ${USER_NOTIFICATION_LIMITS.callsPerRun} notifications, so this one was not shown and further calls will be refused the same way. Put anything else in your normal response, which the user sees in the task.`,
  delivery_failed:
    'The notification could not be delivered, so nothing was shown. Do not retry — state the update in your normal response instead.',
} as const;

/**
 * The two truthful success notes, split by WHERE the words ended up.
 *
 * The single note these replaced said "Delivered: the user is notified with
 * exactly this text", which the boundary could not know and which was false
 * every time the app was focused — the model then told the user it had sent a
 * reminder nobody ever saw. Neither of these claims a banner appeared.
 */
const POSTED_NOTES = {
  chat: 'Posted in this routine’s chat under the routine’s name, so the user finds it whether or not the app is open; a banner is also shown unless they are already looking at that task. Do not repeat it in your reply, and do not send another unless something new changes.',
  bannerOnly:
    'Handed to the notification shell as a banner, shown while the app is in the background. This run has no routine chat to post into, so if the user is looking at the app what they see is your normal response in this task — put anything that matters there. Do not send another notification unless something new changes.',
} as const;

/**
 * Collapse the body to the single banner-shaped line main will show: newlines
 * (and all whitespace runs) become one space, and the ends are trimmed. Done
 * HERE, before the length check, so a body that fits once flattened is not
 * refused for characters the banner would never render.
 */
function normalizeBody(body: string): string {
  return body.replace(/\s+/gu, ' ').trim();
}

export function buildUserNotifyTools(ctx: UserNotifyToolContext): ToolSet {
  const notifyUserTool = tool({
    description: NOTIFY_USER_DESCRIPTION,
    inputSchema: notifyUserInputSchema,
    async execute(input: NotifyUserInput, options: { readonly toolCallId: string }) {
      const body = normalizeBody(input.body);
      if (body.length === 0) {
        return refusal('empty_body');
      }
      if (body.length > USER_NOTIFICATION_LIMITS.bodyCharacters) {
        return refusal('body_too_long');
      }
      const runId = ctx.sender.runScope?.() ?? null;
      if (runId === null) {
        // No trusted run identity means no honest way to enforce the per-run
        // cap or stamp the frame, so the ping fails closed before the port.
        return refusal('delivery_failed');
      }
      if (ctx.tally.count(runId) >= USER_NOTIFICATION_LIMITS.callsPerRun) {
        return refusal('limit_reached');
      }
      const outcome = ctx.notifier.deliver({
        runId,
        agentId: ctx.sender.agentId,
        toolCallId: options.toolCallId,
        body,
      });
      if (!outcome.posted) return refusal(outcome.refusal);
      // Recorded only on delivery: a refused frame post spent no attention, so
      // it must not consume one of the three the run is allowed.
      ctx.tally.record(runId);
      return {
        ok: true as const,
        posted: true as const,
        chat: outcome.chat,
        banner: outcome.banner,
        note: outcome.chat ? POSTED_NOTES.chat : POSTED_NOTES.bannerOnly,
      };
    },
  });

  return {
    [NOTIFY_USER_TOOL_NAME]: attachGatedToolMetadata(notifyUserTool, {
      permissionKey: NOTIFY_USER_PERMISSION_KEY,
      // See summaries.ts: argued to `low` rather than defaulted — nothing
      // leaves the machine, nothing runs, nothing is spent but attention,
      // and the per-run cap bounds that.
      riskProfile: 'low',
      // NOT a filesystem target — without this the fs preflight resolves a
      // `path` this call does not carry and refuses every ping out-of-grant
      // (the trap `web.fetch` and the capability facade each found once).
      targetKind: 'capability',
      summarize: (toolInput) => summarizeUserNotification(toolInput),
    }),
  };
}

function refusal(kind: keyof typeof REFUSAL_NOTES) {
  return {
    ok: false as const,
    posted: false as const,
    refusal: kind,
    note: REFUSAL_NOTES[kind],
  };
}

export { NOTIFY_USER_TOOL_NAME };
