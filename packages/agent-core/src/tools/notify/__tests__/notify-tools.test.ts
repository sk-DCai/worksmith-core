// `notify_user` — the model-facing half.
//
// The tests that matter most are about the three ways this tool could quietly
// become something else: a ping that grows into a channel (the length cap), a
// run that pings forever (the per-run tally), and a gated tool that forgot its
// metadata and therefore passes the permission layer entirely.

import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata, hasFilesystemTarget } from '../../tool-metadata.js';
import type { UserNotificationPort, UserNotificationRequest } from '../notifier-port.js';
import {
  buildUserNotifyTools,
  createUserNotificationTally,
  type UserNotifyToolContext,
} from '../notify-tools.js';
import {
  NOTIFY_USER_PERMISSION_KEY,
  NOTIFY_USER_TOOL_NAME,
  USER_NOTIFICATION_LIMITS,
} from '../permission-keys.js';

interface Harness {
  readonly tools: ReturnType<typeof buildUserNotifyTools>;
  readonly seen: UserNotificationRequest[];
}

function harness(overrides: Partial<UserNotifyToolContext> = {}): Harness {
  const seen: UserNotificationRequest[] = [];
  const notifier: UserNotificationPort = {
    deliver: (request) => {
      seen.push(request);
      return { posted: true, chat: false, banner: 'requested' };
    },
  };
  return {
    tools: buildUserNotifyTools({
      notifier,
      sender: { agentId: 'agent-atlas', runScope: () => 'runtime-run-1' },
      tally: createUserNotificationTally(),
      ...overrides,
    }),
    seen,
  };
}

const call = async (
  tools: Harness['tools'],
  input: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const tool = tools[NOTIFY_USER_TOOL_NAME] as {
    execute: (value: unknown, context: unknown) => Promise<Record<string, unknown>>;
  };
  return tool.execute(input, { toolCallId: 'tool-call-1' });
};

describe('notify_user carries gate metadata, which is the whole reason it is reachable', () => {
  it('declares its own permission key rather than borrowing one', () => {
    const metadata = getGatedToolMetadata(harness().tools[NOTIFY_USER_TOOL_NAME]);
    expect(metadata?.permissionKey).toBe(NOTIFY_USER_PERMISSION_KEY);
  });

  it('declares a NON-filesystem target, without which every ping is out-of-grant', () => {
    expect(hasFilesystemTarget(harness().tools[NOTIFY_USER_TOOL_NAME])).toBe(false);
  });

  it('authors its own card copy, and the card echoes the banner-bound body', () => {
    const metadata = getGatedToolMetadata(harness().tools[NOTIFY_USER_TOOL_NAME]);
    const summary = metadata?.summarize({ body: 'The deploy finished' });
    expect(summary?.question).toContain('notification');
    expect(summary?.riskProfile).toBe('low');
    expect(summary?.target).toBe('notify:user');
    expect(summary?.redactedArgs).toEqual({ body: 'The deploy finished' });
  });
});

describe('the body is normalized and bounded before anything is delivered', () => {
  it('collapses newlines to spaces and trims before posting', async () => {
    const { tools, seen } = harness();
    await call(tools, { body: '  Build broke\non main  ' });
    expect(seen[0]?.body).toBe('Build broke on main');
  });

  it('refuses a body that is empty once trimmed, without reaching the port', async () => {
    const { tools, seen } = harness();
    const result = await call(tools, { body: ' \n \n ' });
    expect(result).toMatchObject({ ok: false, posted: false, refusal: 'empty_body' });
    expect(seen).toHaveLength(0);
  });

  it('refuses a normalized body over 240 characters with copy that says to shorten', async () => {
    const { tools, seen } = harness();
    const result = await call(tools, {
      body: 'x'.repeat(USER_NOTIFICATION_LIMITS.bodyCharacters + 1),
    });
    expect(result).toMatchObject({ ok: false, posted: false, refusal: 'body_too_long' });
    expect(String(result['note'])).toContain('240');
    expect(seen).toHaveLength(0);
  });

  it('admits a body that fits only once its whitespace is flattened', async () => {
    const { tools, seen } = harness();
    // 239 characters of content plus enough doubled whitespace to exceed 240
    // raw; the flattened form is what the banner shows, so it is what counts.
    const result = await call(tools, { body: `${'x'.repeat(239)}\n\n\n\n` });
    expect(result).toMatchObject({ ok: true, posted: true });
    expect(seen[0]?.body).toHaveLength(239);
  });
});

describe('the per-run cap is three, and the tally survives a per-turn tool-set rebuild', () => {
  it('refuses the fourth call of a run with honest copy, without reaching the port', async () => {
    const { tools, seen } = harness();
    for (let index = 0; index < USER_NOTIFICATION_LIMITS.callsPerRun; index += 1) {
      expect(await call(tools, { body: `ping ${index}` })).toMatchObject({ posted: true });
    }
    const fourth = await call(tools, { body: 'one more' });
    expect(fourth).toMatchObject({ ok: false, posted: false, refusal: 'limit_reached' });
    expect(seen).toHaveLength(USER_NOTIFICATION_LIMITS.callsPerRun);
  });

  it('counts across rebuilt tool sets because the composition owns the tally', async () => {
    const tally = createUserNotificationTally();
    const seen: UserNotificationRequest[] = [];
    const context = {
      notifier: {
        deliver: (request: UserNotificationRequest) => {
          seen.push(request);
          return { posted: true as const, chat: false, banner: 'requested' as const };
        },
      },
      sender: { agentId: 'agent-atlas', runScope: () => 'runtime-run-1' },
      tally,
    };
    const firstTurn = buildUserNotifyTools(context);
    await call(firstTurn, { body: 'one' });
    await call(firstTurn, { body: 'two' });
    await call(firstTurn, { body: 'three' });
    // A new turn rebuilds the tool set; the run is the same run.
    const secondTurn = buildUserNotifyTools(context);
    const fourth = await call(secondTurn, { body: 'four' });
    expect(fourth).toMatchObject({ refusal: 'limit_reached' });
    expect(seen).toHaveLength(3);
  });

  it('does not spend a slot on a refused delivery', async () => {
    let refuse = true;
    const tools = buildUserNotifyTools({
      notifier: {
        deliver: () =>
          refuse
            ? { posted: false as const, refusal: 'delivery_failed' as const }
            : { posted: true as const, chat: false, banner: 'requested' as const },
      },
      sender: { agentId: 'agent-atlas', runScope: () => 'runtime-run-1' },
      tally: createUserNotificationTally(),
    });
    expect(await call(tools, { body: 'lost' })).toMatchObject({ refusal: 'delivery_failed' });
    refuse = false;
    for (let index = 0; index < USER_NOTIFICATION_LIMITS.callsPerRun; index += 1) {
      expect(await call(tools, { body: `ping ${index}` })).toMatchObject({ posted: true });
    }
  });
});

describe('the sender is the run’s identity, never the model’s', () => {
  it('stamps the bound agent and the trusted runtime scope onto the request', async () => {
    const { tools, seen } = harness();
    await call(tools, { body: 'hello', agentId: 'agent-finance' });
    expect(seen[0]?.agentId).toBe('agent-atlas');
    expect(seen[0]?.runId).toBe('runtime-run-1');
  });

  it('fails closed without a trusted runtime scope and never reaches the port', async () => {
    const { tools, seen } = harness({
      sender: { agentId: 'agent-atlas', runScope: () => null },
    });
    const result = await call(tools, { body: 'hello' });
    expect(result).toMatchObject({ ok: false, posted: false, refusal: 'delivery_failed' });
    expect(seen).toHaveLength(0);
  });
});

describe('the result says where the words went, and never claims a banner was seen', () => {
  it('reports the boundary’s own answer for a routine ping and points the model at the chat', async () => {
    const tools = buildUserNotifyTools({
      notifier: { deliver: () => ({ posted: true, chat: true, banner: 'requested' }) },
      sender: { agentId: 'agent-atlas', runScope: () => 'runtime-run-1' },
      tally: createUserNotificationTally(),
    });
    const result = await call(tools, { body: 'Water break — go drink a glass.' });
    expect(result).toMatchObject({ ok: true, posted: true, chat: true, banner: 'requested' });
    expect(String(result['note'])).toContain('chat');
    // A routine ping now banners over a focused window too, unless the reader
    // has that task open — so the note must not repeat the old "background
    // only" rule that hid four water reminders.
    expect(String(result['note'])).toContain('already looking at that task');
    expect(String(result['note'])).not.toContain('background');
    // The old note promised delivery main had already dropped; nothing may say
    // the user was notified, because this side cannot know it.
    expect(String(result['note'])).not.toContain('Delivered');
    expect(result).not.toHaveProperty('delivered');
  });

  it('says only that the banner was asked for when there is no chat to post into', async () => {
    const { tools } = harness();
    const result = await call(tools, { body: 'The deploy finished.' });
    expect(result).toMatchObject({ ok: true, posted: true, chat: false, banner: 'requested' });
    // No routine chat to post into, so the background rule is the whole truth
    // here — and the note says why rather than stating it as a general law.
    expect(String(result['note'])).toContain('no routine chat');
    expect(String(result['note'])).toContain('background');
  });

  it('stamps the runtime’s tool call id, so a resumed call re-posts nothing new', async () => {
    const { tools, seen } = harness();
    await call(tools, { body: 'hello' });
    expect(seen[0]?.toolCallId).toBe('tool-call-1');
  });
});
