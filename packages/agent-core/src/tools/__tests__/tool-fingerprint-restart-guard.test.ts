import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';

// THE GUARD (CL-531). Every agent-core tool builder is built in two fresh
// module graphs, as after a relaunch, and each tool's fingerprint must match.
// A tool whose input schema validates at runtime (refine, transform, lazy…)
// without registerToolSchemaSemanticIdentity gets a per-process identity, and a
// resumed run using it would be refused. Builders only read their context when
// a tool runs, so a stand-in context is enough to build them.

/** A value that answers any property read, call or coercion, for building only. */
function standIn(): unknown {
  const target = () => standIn();
  return new Proxy(target, {
    get: (_, key) => {
      if (key === Symbol.toPrimitive) return () => 60;
      if (key === 'then') return undefined;
      return standIn();
    },
    apply: () => standIn(),
  });
}

const BUILDERS = [
  ['a2a/messenger-tools.js', 'buildAgentMessengerTools'],
  ['a2a/handover-tools.js', 'buildHandoverReadTools'],
  ['a2a/request-tools.js', 'buildRequestTools'],
  ['ask-user/ask-user-tools.js', 'buildAskUserTools'],
  ['capabilities/capability-tools.js', 'buildCapabilityTools'],
  ['code/code-tools.js', 'buildCodeTools'],
  ['delegation/delegation-tools.js', 'buildDurableDelegationTools'],
  ['delegation/task-relay-tools.js', 'buildTaskRelayTools'],
  ['documents/document-tools.js', 'buildDocumentTools'],
  ['fetch/fetch-tools.js', 'buildFetchTools'],
  ['fs/fs-tools.js', 'buildFsTools'],
  ['inspect/inspect-tools.js', 'buildInspectTools'],
  ['media/media-tools.js', 'buildMediaTools'],
  ['media/transcription-tool.js', 'buildTranscriptionTool'],
  ['media-edit/index.js', 'buildMediaEditingTools'],
  ['notify/notify-tools.js', 'buildUserNotifyTools'],
  ['schedules/schedule-tools.js', 'buildScheduleTools'],
  ['shell/shell-tools.js', 'buildShellTools'],
  ['skills/skill-read-tools.js', 'buildSkillReadTools'],
  ['skills/skill-stage-tools.js', 'buildSkillStageTools'],
  ['agent-config/configure-self-tools.js', 'buildConfigureSelfTools'],
] as const;

async function fingerprintsInFreshProcess() {
  vi.resetModules();
  const { fingerprintTools } = await import('../../turn-loop/turn-checkpoint.js');
  const fingerprints: Record<string, string> = {};
  const unbuilt: string[] = [];
  for (const [module, builder] of BUILDERS) {
    const exports = (await import(`../${module}`)) as Record<string, (context: unknown) => ToolSet>;
    let tools: ToolSet;
    try {
      tools = exports[builder]?.(standIn()) ?? {};
    } catch {
      unbuilt.push(builder);
      continue;
    }
    for (const [name, definition] of Object.entries(tools)) {
      fingerprints[`${builder}:${name}`] = await fingerprintTools({ [name]: definition });
    }
  }
  return { fingerprints, unbuilt };
}

describe('every agent-core tool keeps its fingerprint across a restart', () => {
  it('builds each tool twice in fresh processes and gets the same fingerprint', async () => {
    const first = await fingerprintsInFreshProcess();
    const second = await fingerprintsInFreshProcess();
    // Every builder must be coverable; a new builder is added to BUILDERS.
    expect(first.unbuilt).toEqual([]);
    expect(Object.keys(first.fingerprints).length).toBeGreaterThan(20);
    expect(second.fingerprints).toEqual(first.fingerprints);
  });
});
