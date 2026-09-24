import type { LoadedSkillContext } from '@worksmith/protocol';
import type { MemoryRecallSnippet } from './memory-ports.js';

export interface PromptBuilder {
  build(input: PromptBuilderInput): string | Promise<string>;
  /** Optional provenance from the same render; custom string-only builders remain opaque. */
  buildWithFragments?(input: PromptBuilderInput): BuiltPrompt | Promise<BuiltPrompt>;
}

export interface BuiltPrompt {
  readonly instructions: string;
  readonly fragments: readonly { readonly name: string; readonly text: string }[];
}

export interface PromptBuilderInput {
  readonly agentId: string;
  readonly conversationId: string;
  readonly taskId?: string;
  readonly projectId?: string;
  readonly userPrompt: string;
  readonly digestSnippets: readonly MemoryRecallSnippet[];
  readonly designSystem: string | null;
  readonly skillContextSection: string | null;
  readonly verifiedSkillContext?: LoadedSkillContext | null;
  /** The running agent's configured instructions, or null when it has none. */
  readonly agentPersona: string | null;
  /**
   * The host clock at the moment this turn was prepared, and the IANA zone to
   * state it in. Both are resolved once by `turn-preparation.ts` and passed in
   * rather than read here, so a built prompt stays a pure function of its
   * inputs — and so the only clock in the turn is the one the loop already
   * injects.
   */
  readonly nowMs: number;
  readonly timeZone: string;
}
