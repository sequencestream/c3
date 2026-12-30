import { describe, it, expect, vi } from 'vitest'
import { buildQueueSchedulerTools } from './queue-scheduler-tools.js'

function setup() {
  const submit = vi.fn()
  const controller = new AbortController()
  const tools = buildQueueSchedulerTools({
    signal: controller.signal,
    history: [],
    submit,
    snapshot: {
      tracked: true,
      actions: [],
      mergeIntentId: 'allowed',
      recoverMerge: false,
      intervalSeconds: 60,
      nextRetryInSeconds: null,
      blocked: [],
    },
  })
  const call = (name: string, args: unknown = {}) =>
    tools.find((t) => t.name === name)!.handler(args)
  return { submit, controller, call }
}
describe('queue scheduler plan', () => {
  it('requires a fresh snapshot, then a plan, then one bounded sleep', async () => {
    const { submit, call } = setup()
    expect((await call('submit_scheduling_plan')).isError).toBe(true)
    await call('get_queue_state')
    expect((await call('sleep_until_next_check', { reason: 'ok' })).isError).toBe(true)
    await call('submit_scheduling_plan', { mergeIntentId: 'allowed' })
    expect((await call('submit_scheduling_plan')).isError).toBe(true)
    expect(submit).not.toHaveBeenCalled()
    expect(
      (await call('sleep_until_next_check', { reason: 'busy', maxWaitSeconds: 1 })).isError,
    ).toBe(true)
    await call('sleep_until_next_check', { reason: 'busy', maxWaitSeconds: 40 })
    expect(submit).toHaveBeenCalledWith({ mergeIntentId: 'allowed', waitMs: 40000, reason: 'busy' })
    expect((await call('sleep_until_next_check', { reason: 'again' })).isError).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)
  })
  it('refuses unlisted merges and injected workspace parameters', async () => {
    const { call, submit } = setup()
    await call('get_queue_state')
    expect((await call('submit_scheduling_plan', { mergeIntentId: 'other' })).isError).toBe(true)
    expect((await call('submit_scheduling_plan', { workspacePath: '/other' })).isError).toBe(true)
    expect(submit).not.toHaveBeenCalled()
  })
  it('rejects stale requests after cancellation', async () => {
    const { call, controller, submit } = setup()
    await call('get_queue_state')
    await call('submit_scheduling_plan')
    controller.abort()
    expect((await call('sleep_until_next_check', { reason: 'late' })).isError).toBe(true)
    expect(submit).not.toHaveBeenCalled()
  })
})
