/**
 * Why a tool call did not happen, in the person's words — ONE copy for the two
 * surfaces that print it: the settled receipt main writes to `run_tool_receipts`
 * (`settle-tool-receipts.ts`) and the live row the renderer derives from the
 * stream (`task-run-tool-receipt.ts`). Two copies drifted once (review of #302):
 * the settled transcript told a ruleset refusal from a person's Deny while the
 * live Tasks panel still blamed the person for both.
 *
 * `declined` is a Deny the PERSON answered on a card. `policy` is a refusal the
 * ruleset decided — a bucket set to block, read-only mode, a standing deny —
 * which the SDK records as an approval it raised and answered itself
 * (`isAutomatic`); nobody was asked, so "you didn’t approve this" would be a
 * false statement about the person (F-R15-5).
 */
export const TOOL_RECEIPT_REASONS = {
  declined: 'You didn’t approve this.',
  policy: 'This agent’s permissions don’t allow this.',
  unanswered: 'The run ended before this was approved.',
  unobserved: 'The run ended before this call reported back.',
} as const;
