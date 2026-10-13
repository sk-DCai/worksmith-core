import { type AgentCreateRequest, agentCreateRequestSchema } from './agent.js';

/** Persisted identity data is supplied by the UI's identity palette authority. */
export interface AgentCreationIdentity {
  readonly avatarGlyph: string;
  readonly accentColor: string;
}

const identitySchema = agentCreateRequestSchema.pick({ avatarGlyph: true, accentColor: true });

/** Every creation path starts conservatively; later explicit choices stay explicit. */
export function agentCreationDefaults(
  identity: AgentCreationIdentity
): Pick<AgentCreateRequest, 'avatarGlyph' | 'accentColor' | 'approvalPosture'> {
  return { ...identitySchema.parse(identity), approvalPosture: 'ask-before-changes' };
}

/** The caller supplies shared identity choices, without a protocol-to-UI dependency. */
export function randomAgentCreationDefaults(
  choices: { readonly glyphs: readonly string[]; readonly colors: readonly string[] },
  random: () => number = Math.random
): ReturnType<typeof agentCreationDefaults> {
  function pick(values: readonly string[]): string {
    if (values.length === 0) throw new Error('Agent identity choices must not be empty');
    const draw = random();
    if (!Number.isFinite(draw) || draw < 0 || draw >= 1)
      throw new Error('Agent identity random value must be in [0, 1)');
    const value = values[Math.floor(draw * values.length)];
    if (value === undefined) throw new Error('Agent identity choice is unavailable');
    return value;
  }
  return agentCreationDefaults({
    avatarGlyph: pick(choices.glyphs),
    accentColor: pick(choices.colors),
  });
}
