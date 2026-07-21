import { z } from 'zod';
import { idSchema, isoTimestampSchema } from './common.js';

export const permissionActionSchema = z.enum(['allow', 'ask', 'deny']);
export type PermissionAction = z.infer<typeof permissionActionSchema>;

export const permissionRuleSchema = z.object({
  permission: z.string().min(1),
  pattern: z.string().min(1),
  action: permissionActionSchema,
});
export type PermissionRule = z.infer<typeof permissionRuleSchema>;

export const rulesetLayerTagSchema = z.enum(['defaults', 'posture', 'card', 'session']);
export type RulesetLayerTag = z.infer<typeof rulesetLayerTagSchema>;

export const rulesetLayerSchema = z.object({
  layer: rulesetLayerTagSchema,
  /** Rules are evaluated in array order; the last matching rule wins. */
  rules: z.array(permissionRuleSchema),
});
export type RulesetLayer = z.infer<typeof rulesetLayerSchema>;

export const hardlineRuleSchema = permissionRuleSchema.extend({
  action: z.literal('deny'),
});
export type HardlineRule = z.infer<typeof hardlineRuleSchema>;

const layerPosition = new Map<RulesetLayerTag, number>([
  ['defaults', 0],
  ['posture', 1],
  ['card', 2],
  ['session', 3],
]);

export const rulesetSchema = z
  .object({
    id: idSchema,
    agentId: idSchema,
    /** Layers are evaluated in array order; the last matching rule across all layers wins. */
    layers: z.array(rulesetLayerSchema),
    hardlineBlocklist: z.array(hardlineRuleSchema),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .superRefine(({ layers }, context) => {
    const invalidLayerIndex = layers.findIndex(({ layer }, index) => {
      const position = layerPosition.get(layer);
      const previousPosition =
        index > 0 ? layerPosition.get(layers[index - 1]?.layer ?? layer) : -1;
      return (
        position === undefined || previousPosition === undefined || position <= previousPosition
      );
    });

    if (invalidLayerIndex !== -1) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Ruleset layers must be unique and ordered defaults, posture, card, session',
        path: ['layers', invalidLayerIndex, 'layer'],
      });
    }
  });
export type Ruleset = z.infer<typeof rulesetSchema>;

/**
 * The runtime-ready ruleset the pure evaluator consumes (W3 §D3). It is a
 * flattened projection of {@link rulesetSchema}: the compiler
 * (`apps/desktop/src/agent/permissions/compile-ruleset.ts`) turns the durable
 * ruleset/rules rows, folder grants, postures, and non-expired approval grants
 * into ordered layers plus the hardline blocklist. The evaluator never reads
 * SQLite — it is handed this shape in runtime-only context.
 */
export const compiledRulesetSchema = z
  .object({
    agentId: idSchema,
    /** Layers in enforced order (defaults, posture, card, session); last match wins. */
    layers: z.array(rulesetLayerSchema),
    /** Unconditional deny rules no layer can override (hermes tier 1). */
    hardlineBlocklist: z.array(hardlineRuleSchema),
  })
  .strict();
export type CompiledRuleset = z.infer<typeof compiledRulesetSchema>;

/**
 * The input a gated tool call presents to {@link compiledRulesetSchema}'s
 * evaluator. `permission` is the tool's `permissionKey` (e.g. `fs.write`);
 * `target` is the wildcard-matched value (e.g. the resolved path). Both the
 * rule's `permission` and `pattern` fields are matched against these.
 */
export const permissionEvaluationInputSchema = z
  .object({
    permission: z.string().min(1),
    target: z.string().min(1),
  })
  .strict();
export type PermissionEvaluationInput = z.infer<typeof permissionEvaluationInputSchema>;

/** How a matched rule (or the absence of one) resolved. */
export const permissionMatchedLayerSchema = z.union([
  rulesetLayerTagSchema,
  z.literal('hardline'),
  z.literal('default'),
]);
export type PermissionMatchedLayer = z.infer<typeof permissionMatchedLayerSchema>;

/**
 * The pure evaluator's verdict (W3 §D3). `matchedRuleId` is the rule that
 * decided the effect, or the sentinel `'hardline'`/`'default'` when no ordinary
 * rule matched.
 */
export const permissionDecisionSchema = z
  .object({
    effect: permissionActionSchema,
    matchedLayer: permissionMatchedLayerSchema,
    matchedRuleId: z.union([idSchema, z.literal('hardline'), z.literal('default')]),
  })
  .strict();
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>;

/**
 * How the user resolved an approval card (W3 §D6). `once` allows this call and
 * writes no standing grant; `always` writes an {@link approvalGrantSchema} row
 * and appends a session-layer allow rule for the rest of the run.
 */
export const grantModeSchema = z.enum(['once', 'always']);
export type GrantMode = z.infer<typeof grantModeSchema>;

/**
 * The category a standing grant covers (W3 §C). The `shell_command` member is
 * reserved for the deferred shell family (D5); no shell grant is minted in W3.
 */
export const approvalGrantCategorySchema = z.enum([
  'file_write',
  'file_edit',
  'file_read',
  'folder_access',
  'shell_command',
]);
export type ApprovalGrantCategory = z.infer<typeof approvalGrantCategorySchema>;
