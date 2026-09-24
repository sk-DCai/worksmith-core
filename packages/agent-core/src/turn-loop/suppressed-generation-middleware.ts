import type { LanguageModelMiddleware } from 'ai';

/**
 * The generation an approval replay gets instead of the provider: an immediate,
 * empty, zero-usage `tool-calls`. `wrapStream` deliberately never invokes `doStream`,
 * so no request leaves the process — the turn's remaining work (executing the
 * approved call, settling the suspended message's card part) all happens in the
 * SDK's pre-generation resume phase, which this middleware does not touch. The
 * usage object reports `undefined` rather than zero because nothing was
 * measured: the empty-response guard's evidence rule reads absent usage as
 * "cannot classify", which is the honest reading of a step no provider saw.
 */
export function suppressedGenerationMiddleware(): LanguageModelMiddleware {
  return {
    wrapStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage: {
              inputTokens: {
                total: undefined,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: undefined, text: undefined, reasoning: undefined },
            },
          });
          controller.close();
        },
      }),
    }),
  };
}
