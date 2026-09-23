import { a2aChannels } from './a2a-channels.js';
import { accountChannels } from './account-channels.js';
import { agentChannels } from './agent-channels.js';
import { agentsChannels } from './agents-channels.js';
import { analyticsChannels } from './analytics-channels.js';
import { approvalsChannels } from './approvals-channels.js';
import { appsChannels } from './apps-channels.js';
import { artifactChannels } from './artifact-document.js';
import { automationChannels } from './automation-channels.js';
import { browserChannels } from './browser-channels.js';
import { channelsChannels } from './channels-channels.js';
import { composioChannels } from './composio-channels.js';
import { firstUseChannels } from './first-use-channels.js';
import { footprintsChannels } from './footprints-channels.js';
import { groupsChannels } from './groups-channels.js';
import { memoryChannels } from './memory-channels.js';
import { modelsChannels } from './models-channels.js';
import { permissionsChannels } from './permissions-channels.js';
import { shellChannels } from './shell-channels.js';
import { skillsChannels } from './skills-channels.js';
import { storeChannels } from './store-channels.js';
import { tasksChannels } from './tasks-channels.js';
import { transcriptChannels } from './transcript-channels.js';
import { workspaceChannels } from './workspace-channels.js';

interface ModelsChannels extends Readonly<typeof modelsChannels> {}

/** Named domain references keep declaration serialization bounded as channels grow. */
type ComposedChannelMap = {
  readonly shell: typeof shellChannels;
  readonly agent: typeof agentChannels;
  readonly store: typeof storeChannels;
  readonly automation: typeof automationChannels;
  readonly analytics: typeof analyticsChannels;
  readonly tasks: typeof tasksChannels;
  readonly channels: typeof channelsChannels;
  readonly agents: typeof agentsChannels;
  readonly a2a: typeof a2aChannels;
  readonly apps: typeof appsChannels;
  readonly groups: typeof groupsChannels;
  readonly composio: typeof composioChannels;
  readonly skills: typeof skillsChannels;
  readonly models: ModelsChannels;
  readonly browser: typeof browserChannels;
  readonly approvals: typeof approvalsChannels;
  readonly workspace: typeof workspaceChannels;
  readonly permissions: typeof permissionsChannels;
  readonly memory: typeof memoryChannels;
  readonly footprints: typeof footprintsChannels;
  readonly transcript: typeof transcriptChannels;
  readonly artifacts: typeof artifactChannels;
  readonly account: typeof accountChannels;
  readonly firstUse: typeof firstUseChannels;
};

/**
 * The typed IPC channel map — the spine of the process boundary
 * (ARCHITECTURE.md §6). The preload surface (`window.worksmith.*`) is
 * generated from these process and feature namespaces.
 */
export const channelMap: ComposedChannelMap = {
  shell: shellChannels,
  agent: agentChannels,
  store: storeChannels,
  automation: automationChannels,
  analytics: analyticsChannels,
  tasks: tasksChannels,
  channels: channelsChannels,
  agents: agentsChannels,
  a2a: a2aChannels,
  apps: appsChannels,
  groups: groupsChannels,
  composio: composioChannels,
  skills: skillsChannels,
  models: modelsChannels,
  browser: browserChannels,
  approvals: approvalsChannels,
  workspace: workspaceChannels,
  permissions: permissionsChannels,
  memory: memoryChannels,
  footprints: footprintsChannels,
  transcript: transcriptChannels,
  artifacts: artifactChannels,
  account: accountChannels,
  firstUse: firstUseChannels,
} as const;

export type ChannelMap = typeof channelMap;

/** Top-level namespaces exposed on the preload bridge. */
export type ChannelNamespace = keyof ChannelMap;
