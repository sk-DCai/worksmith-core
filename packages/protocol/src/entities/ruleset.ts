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
