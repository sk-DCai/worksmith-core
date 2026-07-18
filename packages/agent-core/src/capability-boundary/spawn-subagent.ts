// These local boundary mechanics graduate to @worksmith/capability-protocol later.

import { err, ok, type Result } from '../shared/result.js';
import {
  type SubagentError,
  type SubagentResult,
  SubagentResultSchema,
  type SubagentRunner,
  SubagentSpawnInputSchema,
} from './subagent-contract.js';

function pathFromZod(path: readonly PropertyKey[]): readonly (string | number)[] {
  return path.map((part) => (typeof part === 'number' ? part : String(part)));
}

export async function spawnSubagent(
  input: unknown,
  runner: SubagentRunner
): Promise<Result<SubagentResult, SubagentError>> {
  const parsedInput = SubagentSpawnInputSchema.safeParse(input);
  if (!parsedInput.success) {
    const issue = parsedInput.error.issues[0];
    return err({
      kind: 'validation_error',
      message: issue?.message ?? 'invalid subagent spawn input',
      path: issue ? pathFromZod(issue.path) : [],
    });
  }
  const result = await runner(parsedInput.data);
  if (!result.ok) return result;
  const parsedResult = SubagentResultSchema.safeParse(result.value);
  if (!parsedResult.success) {
    const issue = parsedResult.error.issues[0];
    return err({
      kind: 'validation_error',
      message: issue?.message ?? 'invalid subagent result',
      path: issue ? pathFromZod(issue.path) : [],
    });
  }
  return ok(parsedResult.data);
}
