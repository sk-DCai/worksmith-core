import { z } from 'zod';

/**
 * Main→preload event: the agents table changed (AGENT-LIST-LIVE-1). Agents are
 * made and changed outside the desk's roster — the first goal's creation, an
 * agent renaming itself, onboarding, drives calling the IPC — and this is how
 * the roster hears of it. It names nothing: the roster answers it by
 * re-reading `agents.list`, so no agent content rides a second channel.
 */
export const AGENTS_CHANGED_EVENT_CHANNEL = 'agents:changed';

/** The event's payload: deliberately empty, and strict so nothing can be added to it. */
export const agentsChangedEventSchema = z.object({}).strict();
