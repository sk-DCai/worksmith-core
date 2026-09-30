/**
 * What a resumed turn does when this process's tools no longer fingerprint
 * like the ones its checkpoint was written with.
 *
 * The tool fingerprint hashes each tool's execute source, so ANY rebuild of the
 * app moves it (FINGERPRINT-BUNDLE-1). Refusing every such resume as
 * `validation` meant a task interrupted by a restart could never be continued
 * after an update: the person answered "did this happen?", pressed Continue,
 * and the run failed behind the opaque boundary error.
 *
 * The rule: the fingerprint fences a step that is still OPEN, not the turn. If
 * every call in the checkpoint has its result, no approval is waiting, and
 * every tool those calls named is still offered, nothing from the old tool set
 * will execute again, so the next step can run on the tools this process built
 * (the model API also refuses a history naming a tool the request no longer
 * offers, hence the name check). Otherwise the open call would be replayed
 * against a definition it was never checked with, so the run ends, under a
 * sentence that says what happened.
 */

import { err, ok, type Result } from '../shared/result.js';
import { safeTurnError } from './safe-errors.js';
import type { Logger, RunAgentTurnError, TurnCheckpoint } from './types.js';

/** Why a changed tool set could not be adopted: a closed id, logged, never shown. */
type ToolDriftRefusal = 'approval_pending' | 'call_unsettled' | 'tool_removed';

/**
 * `ok` when the turn may run on this process's tools: a fresh turn, a resume
 * whose tools fingerprint as before, or one {@link driftRefusal} lets adopt the
 * change. Otherwise the `tools_changed_mid_step` error that ends the run.
 */
export function adoptResumeTools(
  checkpoint: Pick<
    TurnCheckpoint,
    'messages' | 'runId' | 'terminalSuspension' | 'toolDefinitionHash'
  > | null,
  toolDefinitionHash: string,
  toolNames: readonly string[],
  logger: Pick<Logger, 'info' | 'warn'>
): Result<void, RunAgentTurnError> {
  if (!checkpoint || checkpoint.toolDefinitionHash === toolDefinitionHash) return ok(undefined);
  const runId = checkpoint.runId;
  const refusal = driftRefusal(checkpoint, new Set(toolNames));
  if (refusal) {
    logger.warn('resume ended: tools changed mid-step', { runId, refusal });
    return err(safeTurnError('tools_changed_mid_step'));
  }
  logger.info('resumed with rebuilt tools', {
    runId,
    fromHash: hashPrefix(checkpoint.toolDefinitionHash),
    toHash: hashPrefix(toolDefinitionHash),
  });
  return ok(undefined);
}

/**
 * Settlement is read in message order, per invocation: a call id may be reused
 * (turn-approval-resume.ts), so each `tool-call` or `tool-approval-request`
 * reopens its id and only a later `tool-result` closes it again. A result from
 * before the reuse never settles the new invocation.
 */
function driftRefusal(
  checkpoint: Pick<TurnCheckpoint, 'messages' | 'terminalSuspension'>,
  offered: ReadonlySet<string>
): ToolDriftRefusal | null {
  if (checkpoint.terminalSuspension) return 'approval_pending';
  const calledNames = new Set<string>();
  const open = new Set<string>();
  for (const message of checkpoint.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'tool-call') {
        calledNames.add(part.toolName);
        open.add(part.toolCallId);
      }
      if (part.type === 'tool-approval-request') open.add(part.toolCallId);
      if (part.type === 'tool-result') open.delete(part.toolCallId);
    }
  }
  if (open.size > 0) return 'call_unsettled';
  for (const toolName of calledNames) {
    if (!offered.has(toolName)) return 'tool_removed';
  }
  return null;
}

/** The first 8 hex characters of a `sha256:<hex>` fingerprint: enough to tell two apart in a log. */
function hashPrefix(hash: string): string {
  return hash.replace(/^sha256:/, '').slice(0, 8);
}
