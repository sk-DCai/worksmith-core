import type { BedrockCatalogModelId } from './model-catalog.js';

/**
 * Where a Bedrock catalogue row's requests go (BEDROCK-MANTLE-1, Saad 2026-10-05).
 *
 * Bedrock serves Claude and GPT through its current endpoint, Mantle: Claude on
 * the Anthropic Messages API, GPT on the OpenAI Responses API, each under its own
 * Mantle model id. Models Mantle does not serve for us stay on the bedrock-runtime
 * Converse route. The STORED id never changes (agents, pins, first use, the eval
 * runner, usage rows and prices all keep the catalogue id); only the id handed to
 * the vendor client is the Mantle one.
 */
export type BedrockRoute =
  | { readonly route: 'mantle-anthropic' | 'mantle-openai'; readonly mantleModelId: string }
  | { readonly route: 'runtime' };

const RUNTIME: BedrockRoute = { route: 'runtime' };

/**
 * One entry per Bedrock catalogue row, checked against the catalogue's own data:
 * a new Bedrock row does not compile until it names its route here. Mantle ids
 * are the ones `GET /v1/models` listed for the account on 2026-10-05. GPT-OSS
 * 120B stays on bedrock-runtime (ruling R2). The Sol row keeps its stored id and
 * goes out as GPT-6.1 Sol (Saad, 2026-10-06), so saved agents and pins still resolve.
 */
const BEDROCK_ROUTES = {
  'us.anthropic.claude-opus-5': {
    route: 'mantle-anthropic',
    mantleModelId: 'anthropic.claude-opus-5',
  },
  'global.anthropic.claude-opus-5-5': {
    route: 'mantle-anthropic',
    mantleModelId: 'anthropic.claude-opus-5-5',
  },
  'us.openai.gpt-6-sol': { route: 'mantle-openai', mantleModelId: 'openai.gpt-6.1-sol' },
  'openai.gpt-oss-120b-1:0': RUNTIME,
} as const satisfies Readonly<Record<BedrockCatalogModelId, BedrockRoute>>;

const ROUTES: ReadonlyMap<string, BedrockRoute> = new Map(Object.entries(BEDROCK_ROUTES));

/** A Bedrock model id's route. An id that is not a catalogue row keeps bedrock-runtime. */
export function bedrockRouteFor(modelId: string): BedrockRoute {
  return ROUTES.get(modelId) ?? RUNTIME;
}
