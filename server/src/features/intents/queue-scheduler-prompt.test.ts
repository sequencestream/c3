import { describe, expect, it } from 'vitest'
import {
  QUEUE_SCHEDULER_TOOL_ALLOWLIST,
  buildQueueSchedulerPrompt,
} from './queue-scheduler-prompt.js'

describe('buildQueueSchedulerPrompt', () => {
  it('lists scheduler MCP tools and round metadata', () => {
    const prompt = buildQueueSchedulerPrompt({
      workspacePath: '/ws/proj',
      tickId: 'tick-1',
      vendor: 'cursor',
      executionId: 'exec-1',
    })
    expect(QUEUE_SCHEDULER_TOOL_ALLOWLIST).toHaveLength(4)
    expect(prompt).toContain('/ws/proj')
    expect(prompt).toContain('tick-1')
    expect(prompt).toContain('get_queue_state')
    expect(prompt).toContain('complete_scheduling_round')
  })
})
