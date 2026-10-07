import { describe, expect, it } from 'vitest';
import { bedrockRouteFor, MODEL_CATALOG } from '../src/index.js';

/**
 * BEDROCK-MANTLE-1: every Bedrock catalogue row names where its requests go, and
 * every Mantle id is one Mantle serves this account (`GET /v1/models`,
 * 2026-10-05, request req_k4yjourikqhtp627uo7buhaeum4giebvznqyh5ad5b62hb7emzsa).
 */
const MANTLE_LISTED = new Set([
  'anthropic.claude-opus-5',
  'anthropic.claude-opus-5-5',
  'openai.gpt-6-sol',
  'openai.gpt-6.1-sol',
  'openai.gpt-oss-120b',
]);

const bedrockRows = MODEL_CATALOG.filter((entry) => entry.providerId === 'bedrock');

describe('the Bedrock route table', () => {
  it('routes Claude and GPT-6.1 Sol to Mantle under listed Mantle ids', () => {
    expect(
      Object.fromEntries(bedrockRows.map((row) => [row.modelId, bedrockRouteFor(row.modelId)]))
    ).toMatchObject({
      'global.anthropic.claude-opus-5-5': {
        route: 'mantle-anthropic',
        mantleModelId: 'anthropic.claude-opus-5-5',
      },
      'us.anthropic.claude-opus-5': {
        route: 'mantle-anthropic',
        mantleModelId: 'anthropic.claude-opus-5',
      },
      // The stored id keeps every saved agent and pin; the request goes to GPT-6.1 Sol.
      'us.openai.gpt-6-sol': { route: 'mantle-openai', mantleModelId: 'openai.gpt-6.1-sol' },
      'openai.gpt-oss-120b-1:0': { route: 'runtime' },
    });
    for (const row of bedrockRows) {
      const route = bedrockRouteFor(row.modelId);
      if (route.route !== 'runtime') expect(MANTLE_LISTED).toContain(route.mantleModelId);
    }
  });

  it('keeps bedrock-runtime for an id that is not a catalogue row', () => {
    expect(bedrockRouteFor('us.anthropic.claude-opus-5-5')).toEqual({ route: 'runtime' });
    expect(bedrockRouteFor('anthropic.claude-opus-5-5')).toEqual({ route: 'runtime' });
  });
});
