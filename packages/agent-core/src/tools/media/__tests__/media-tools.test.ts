import { describe, expect, it } from 'vitest';
import { getGatedToolMetadata } from '../../tool-metadata.js';
import type { MediaGenerationOutcome, MediaGenerationPort } from '../generation-port.js';
import { buildMediaTools } from '../media-tools.js';
import {
  GENERATE_IMAGE_TOOL_NAME,
  MEDIA_GENERATE_PERMISSION_KEY,
  mediaGenerationTarget,
  SPEAK_TEXT_TOOL_NAME,
} from '../permission-keys.js';

function portAnswering(outcome: MediaGenerationOutcome): MediaGenerationPort {
  return {
    generateImage: async () => outcome,
    speakText: async () => outcome,
  };
}

async function run(toolSet: ReturnType<typeof buildMediaTools>, name: string, input: unknown) {
  const definition = toolSet[name] as {
    execute?: (input: unknown, ctx: unknown) => Promise<unknown>;
  };
  if (definition.execute === undefined) throw new Error(`${name} has no execute`);
  return definition.execute(input, {});
}

describe('buildMediaTools', () => {
  it('gates both tools under media.generate with a non-filesystem target', () => {
    const tools = buildMediaTools(portAnswering({ ok: true, artifacts: [] }));
    for (const name of [GENERATE_IMAGE_TOOL_NAME, SPEAK_TEXT_TOOL_NAME]) {
      const metadata = getGatedToolMetadata(tools[name]);
      if (metadata === undefined) throw new Error(`${name} lost its gate metadata`);
      expect(metadata.permissionKey).toBe(MEDIA_GENERATE_PERMISSION_KEY);
      expect(metadata.riskProfile).toBe('medium');
      // Without this the fs preflight resolves a `path` the call does not
      // carry and refuses every generation out_of_grant.
      expect(metadata.targetKind).toBe('capability');
    }
  });

  it('summarizes with the structural media: target and a bounded prompt excerpt', () => {
    const tools = buildMediaTools(portAnswering({ ok: true, artifacts: [] }));
    const metadata = getGatedToolMetadata(tools[GENERATE_IMAGE_TOOL_NAME]);
    const summary = metadata?.summarize({ prompt: 'p'.repeat(500) });
    expect(summary?.target).toBe(mediaGenerationTarget('image-gen'));
    expect(String(summary?.redactedArgs.prompt).length).toBeLessThan(200);
  });

  it('returns the landed artifacts with a note the model can act on', async () => {
    const tools = buildMediaTools(
      portAnswering({ ok: true, artifacts: [{ path: '/tmp/out.png', mimeType: 'image/png' }] })
    );
    const result = (await run(tools, GENERATE_IMAGE_TOOL_NAME, { prompt: 'a red square' })) as {
      ok: boolean;
      artifacts: readonly { path: string }[];
    };
    expect(result.ok).toBe(true);
    expect(result.artifacts[0]?.path).toBe('/tmp/out.png');
  });

  it('maps each refusal to its own fixed note — vendor words never steer the copy', async () => {
    for (const refusal of [
      'modality_unavailable',
      'vendor_refused',
      'generation_failed',
    ] as const) {
      const tools = buildMediaTools(portAnswering({ ok: false, refusal }));
      const result = (await run(tools, SPEAK_TEXT_TOOL_NAME, { text: 'hello' })) as {
        ok: boolean;
        refusal: string;
        note: string;
      };
      expect(result.ok).toBe(false);
      expect(result.refusal).toBe(refusal);
      expect(result.note.length).toBeGreaterThan(20);
    }
  });
});
