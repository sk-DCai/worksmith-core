import type { Agent } from './agent.js';
import type { AgentActivityModel, AgentModelActivity } from './agent-activity-model.js';
import type { AgentModelPin } from './agent-model-pin.js';
import type { InferenceSource } from './inference-source.js';
import type { WorkspaceDefaultPins, WorkspaceRunSource } from './workspace-settings.js';

export interface AgentModelConfiguration {
  readonly sources: readonly Pick<InferenceSource, 'id' | 'providerId'>[];
  readonly pins: readonly AgentModelPin[];
  readonly workspaceDefaults: WorkspaceDefaultPins | null;
  readonly workspaceRunSource?: WorkspaceRunSource | null;
  readonly activityModels?: readonly AgentActivityModel[];
}

/** Configuration resolution never substitutes a disconnected or removed account. */
function resolveStoredAgentModel(
  agent: Pick<
    Agent,
    'id' | 'defaultProviderId' | 'defaultModelId' | 'defaultEffort' | 'modelFollowsDefault'
  >,
  configuration: AgentModelConfiguration,
  activity: AgentModelActivity | 'all-work'
) {
  const override = configuration.activityModels?.find(
    (row) => row.agentId === agent.id && row.activity === activity
  )?.selection;
  if (override) return override;
  const own = configuration.pins.find(
    (pin) => pin.agentId === agent.id && pin.capability === 'reasoning'
  );
  const pin = agent.modelFollowsDefault ? configuration.workspaceDefaults?.reasoning : own;
  if (pin) {
    const providerId =
      pin.sourceId === 'worksmith-managed'
        ? 'worksmith-managed'
        : (configuration.sources.find((source) => source.id === pin.sourceId)?.providerId ?? null);
    return {
      providerId,
      modelId: pin.modelId,
      effort: pin.effort,
      sourceId: pin.sourceId === 'worksmith-managed' ? null : pin.sourceId,
    };
  }
  return {
    providerId: agent.defaultProviderId,
    modelId: agent.defaultModelId,
    effort: agent.defaultEffort,
    sourceId: null,
  };
}

/** The workspace source switch governs the next start; stored choices remain recoverable. */
export function resolveAgentModel(
  agent: Parameters<typeof resolveStoredAgentModel>[0],
  configuration: AgentModelConfiguration,
  activity: AgentModelActivity | 'all-work'
) {
  const selected = resolveStoredAgentModel(agent, configuration, activity);
  const mode = configuration.workspaceRunSource;
  if (!mode || (selected.providerId === 'worksmith-managed') === (mode === 'worksmith'))
    return selected;
  const pin = configuration.workspaceDefaults?.reasoning;
  if (!pin || (pin.sourceId === 'worksmith-managed') !== (mode === 'worksmith')) {
    return { providerId: null, modelId: null, effort: null, sourceId: null };
  }
  return {
    providerId:
      pin.sourceId === 'worksmith-managed'
        ? 'worksmith-managed'
        : (configuration.sources.find((source) => source.id === pin.sourceId)?.providerId ?? null),
    modelId: pin.modelId,
    effort: pin.effort,
    sourceId: pin.sourceId === 'worksmith-managed' ? null : pin.sourceId,
  };
}
