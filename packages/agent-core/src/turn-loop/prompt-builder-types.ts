import type { LoadedSkillContext } from '@worksmith/protocol';
import type { SkillIndexEntry } from '../tools/skills/catalogue-port.js';
import type { MemoryRecallSnippet } from './memory-ports.js';

export interface PromptBuilder {
  build(input: PromptBuilderInput): string | Promise<string>;
  /** Optional provenance from the same render; custom string-only builders remain opaque. */
  buildWithFragments?(input: PromptBuilderInput): BuiltPrompt | Promise<BuiltPrompt>;
}

export interface BuiltPrompt {
  /** The STABLE block (L2-3): identical bytes from turn to turn unless configuration changes. */
  readonly instructions: string;
  readonly fragments: readonly { readonly name: string; readonly text: string }[];
  /**
   * The VOLATILE block (L2-3): per-turn context appended once to the newest user
   * message, after the person's words. Absent or null means nothing to append.
   */
  readonly volatileContext?: string | null;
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
  /** Bodies for THIS turn only (a skill the person mentioned); they ride the volatile block. */
  readonly verifiedSkillContext?: LoadedSkillContext | null;
  /** The agent's attached skills by name and description; the stable block lists them. */
  readonly skillIndex?: readonly SkillIndexEntry[] | null;
  /** Live tool context (the granted-folder list) for the volatile block, in registry order. */
  readonly turnContextNotes?: readonly string[];
  /** The running agent's configured instructions, or null when it has none. */
  readonly agentPersona: string | null;
  /** The app's guidance for this agent (CL-864), stated above the persona, never under its heading. */
  readonly agentGuidance?: string | null;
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
