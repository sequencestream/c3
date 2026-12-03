import type { VendorId } from '@ccc/shared/protocol'
import { automationMcpServerName } from '../automations/mcp-server-name.js'

export const QUEUE_SCHEDULER_TOOL_ALLOWLIST: readonly string[] = [
  'mcp__c3__get_queue_state',
  'mcp__c3__run_dispatch_pass',
  'mcp__c3__merge_intent_prs',
  'mcp__c3__complete_scheduling_round',
]

export const QUEUE_SCHEDULER_MAX_WALL_CLOCK_MS = 15 * 60_000

export function buildQueueSchedulerPrompt(input: {
  workspacePath: string
  tickId: string
  vendor: VendorId
  executionId: string
}): string {
  const mcp = automationMcpServerName(input.vendor, input.executionId)
  const tools = [
    `${mcp}__get_queue_state`,
    `${mcp}__run_dispatch_pass`,
    `${mcp}__merge_intent_prs`,
    `${mcp}__complete_scheduling_round`,
  ]
  return [
    'You are the automation-queue scheduling agent for ONE round in this workspace.',
    `Workspace: ${input.workspacePath}`,
    `Round id: ${input.tickId}`,
    '',
    'In this single turn you MUST use the c3 MCP tools (no prose substitutes):',
    `1. ${tools[0]} — read queue state and merge candidates.`,
    `2. ${tools[1]} — run the kernel dispatch pass (launch/resume/spec/relay only; never merge here).`,
    `3. When auto-merge is enabled and mergeCandidates lists an intent, call ${tools[2]} once per eligible intent (server re-validates).`,
    `4. ${tools[3]} with continueScheduling=true when tracked intents remain (even if all blocked), false when the queue has nothing left to track; reason is a short audit string.`,
    '',
    'Do not approve specs, mark intents done, or answer permission prompts.',
  ].join('\n')
}
