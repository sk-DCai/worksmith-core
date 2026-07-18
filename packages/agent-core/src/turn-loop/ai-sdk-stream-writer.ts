import {
  isStepCount,
  type LanguageModel,
  type ModelMessage,
  readUIMessageStream,
  streamText,
  type Tool,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';

import {
  type RuntimeIdentityContext,
  RuntimeIdentityContextSchema,
} from '../agents/identity-context.js';
import type { AgentStreamInput, AgentStreamResult, StreamWriter } from './types.js';

export interface CreateAiSdkStreamWriterOptions {
  readonly resolveModel: (modelId: string) => LanguageModel | Promise<LanguageModel>;
  readonly writeChunk?: (chunk: UIMessageChunk) => void | Promise<void>;
  readonly generateMessageId?: () => string;
}

function totalTokenCount(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (value === null || typeof value !== 'object') return undefined;
  const total = (value as { total?: unknown }).total;
  return typeof total === 'number' ? total : undefined;
}

type IdentityAwareTool = Tool<never, never, RuntimeIdentityContext>;
type IdentityAwareToolSet = Record<string, IdentityAwareTool>;

function attachIdentityContext(tools: ToolSet): IdentityAwareToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [
      name,
      {
        ...definition,
        contextSchema: RuntimeIdentityContextSchema,
      },
    ])
  ) as IdentityAwareToolSet;
}

async function writeChunks(
  stream: ReadableStream<UIMessageChunk>,
  writeChunk?: (chunk: UIMessageChunk) => void | Promise<void>
): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      await writeChunk?.(next.value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function createAiSdkStreamWriter(options: CreateAiSdkStreamWriterOptions): StreamWriter {
  return {
    async runAgentStream(input: AgentStreamInput): Promise<AgentStreamResult> {
      const model = await options.resolveModel(input.modelId);
      const tools = attachIdentityContext(input.tools);
      const result = streamText<IdentityAwareToolSet, RuntimeIdentityContext>({
        model,
        instructions: input.instructions,
        messages: [...input.messages] as ModelMessage[],
        tools,
        toolsContext: Object.fromEntries(
          Object.keys(tools).map((toolName) => [
            toolName,
            RuntimeIdentityContextSchema.parse(input.toolsContext[toolName]),
          ])
        ),
        maxOutputTokens: input.maxOutputTokens,
        stopWhen: isStepCount(input.maxSteps),
        runtimeContext: input.runtimeContext,
        abortSignal: input.abortSignal,
        ...(input.prepareStep
          ? {
              prepareStep: async ({ stepNumber, messages, steps }) => {
                const prepared = await input.prepareStep?.({
                  stepNumber,
                  messages,
                  steps,
                });
                return prepared
                  ? {
                      ...(prepared.activeTools ? { activeTools: [...prepared.activeTools] } : {}),
                      ...(prepared.messages
                        ? { messages: [...prepared.messages] as ModelMessage[] }
                        : {}),
                    }
                  : undefined;
              },
            }
          : {}),
        ...(input.onStepEnd ? { onStepEnd: input.onStepEnd } : {}),
      });

      let responseMessage: UIMessage | undefined;
      let streamError: unknown;
      const uiStream = result.toUIMessageStream({
        ...(options.generateMessageId ? { generateMessageId: options.generateMessageId } : {}),
        onError: (error) => {
          streamError = error;
          return error instanceof Error ? error.message : 'model stream failed';
        },
      });
      const [writeStream, collectStream] = uiStream.tee();
      const writePromise = writeChunks(writeStream, options.writeChunk);
      try {
        const messageStream = readUIMessageStream({
          stream: collectStream,
          terminateOnError: true,
        });
        for await (const message of messageStream) {
          responseMessage = message;
        }
        await writePromise;
      } catch (cause) {
        await writePromise.catch(() => undefined);
        throw streamError ?? cause;
      }

      const [steps, finishReason, usage] = await Promise.all([
        result.steps,
        result.finishReason,
        result.usage,
      ]);
      return {
        uiMessages: responseMessage ? [responseMessage] : [],
        steps,
        finishReason,
        totalUsage: {
          inputTokens: totalTokenCount(usage.inputTokens),
          outputTokens: totalTokenCount(usage.outputTokens),
        },
      };
    },
  };
}

export type { ToolSet };
