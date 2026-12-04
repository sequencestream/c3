/**
 * Scheduling round MCP bind lifecycle: every exit path must dispose the round token.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import type { AgentConfig } from '@ccc/shared/protocol'
import {
  createQueueSchedulerMcp,
  QUEUE_SCHEDULER_MCP_PATH,
  type QueueSchedulerMcpBinding,
  type ServedQueueSchedulerMcp,
} from '../../transport/queue-scheduler-mcp/index.js'
import {
  markSchedulingRoundSettled,
  resetQueueSchedulerStateForTests,
} from './queue-scheduler-state.js'

const wsA = '/proj/sched-session-a'
const wsB = '/proj/sched-session-b'

vi.mock('../../state.js', () => ({
  resolveWorkspaceRoot: (ref: string) => ref,
  resolveRegisteredWorkspaceRoot: (ref: string) => ref,
}))

vi.mock('./store.js', () => ({
  listIntents: vi.fn(() => [
    { id: 'i1', automate: true, status: 'todo', title: 't', reviewStatus: null, prs: [] },
  ]),
  getIntent: vi.fn(),
  isStoreAvailable: vi.fn(() => true),
}))

vi.mock('./queue-store.js', () => ({
  getQueueControl: vi.fn(() => ({ state: 'running', startedAt: 1, forceSkipped: [] })),
  appendQueueDecisions: vi.fn(() => true),
  getQueueIntentMetaById: vi.fn(() => ({})),
}))

vi.mock('../../kernel/config/index.js', () => ({
  getQueueAutoMergeEnabled: vi.fn(() => false),
  getQueueSchedulerRoundMs: vi.fn(() => 60_000),
}))

vi.mock('./workflow.js', () => ({
  getQueueDetail: vi.fn(() => ({ items: [] })),
  runQueueSchedulingDispatchPass: vi.fn(async () => []),
  runQueueSchedulingMerge: vi.fn(async () => ({ ok: true, detail: 'ok' })),
}))

vi.mock('../automations/relay-session.js', () => ({
  runRelaySession: vi.fn(),
}))

const toolAgent: AgentConfig = {
  id: 'tool-agent-1',
  displayName: 'tool',
  vendor: 'cursor',
  enabled: true,
  configMode: 'system',
  config: { apiKey: '', model: '' },
}

vi.mock('../sessions/agent-target.js', () => ({
  sessionAgentTargetForRole: vi.fn(),
}))

describe('runSchedulingAgentRound — MCP bind lifetime', () => {
  let server: ServerType
  let port: number
  let innerMcp: ServedQueueSchedulerMcp
  let trackingMcp: ServedQueueSchedulerMcp
  let tokenSerial = 0
  const boundScopes: QueueSchedulerMcpBinding[] = []

  const jsonHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }

  const routeUrl = (token: string): URL =>
    new URL(`http://127.0.0.1:${port}${QUEUE_SCHEDULER_MCP_PATH}?token=${token}`)

  const tokenOf = (url: string): string => new URL(url).searchParams.get('token') ?? ''

  const probeToken = async (token: string): Promise<number> => {
    const r = await fetch(routeUrl(token), {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    return r.status
  }

  beforeAll(async () => {
    innerMcp = createQueueSchedulerMcp('http://127.0.0.1', () => {
      tokenSerial += 1
      return `round-token-${tokenSerial}`
    })
    const baseBind = innerMcp.bind.bind(innerMcp)
    trackingMcp = {
      ...innerMcp,
      bind(scope) {
        boundScopes.push(scope)
        return baseBind(scope)
      },
    }
    const app = new Hono()
    app.all(QUEUE_SCHEDULER_MCP_PATH, (c) => innerMcp.handler(c))
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0 }, (info) => {
        port = info.port
        resolve()
      })
    })
  })

  afterAll(() => {
    server?.close()
  })

  beforeEach(async () => {
    tokenSerial = 0
    boundScopes.length = 0
    resetQueueSchedulerStateForTests()
    const { wireQueueSchedulerMcp } = await import('./queue-scheduler-session.js')
    wireQueueSchedulerMcp(trackingMcp)
    const agentTarget = await import('../sessions/agent-target.js')
    vi.mocked(agentTarget.sessionAgentTargetForRole).mockReturnValue({
      ok: true,
      target: { agent: toolAgent },
    } as never)
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockReset()
  })

  afterEach(async () => {
    const { wireQueueSchedulerMcp } = await import('./queue-scheduler-session.js')
    wireQueueSchedulerMcp(null as never)
    resetQueueSchedulerStateForTests()
  })

  it('disposes the round token after relay settles normally', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockImplementation(async () => {
      const scope = boundScopes.at(-1)!
      markSchedulingRoundSettled(scope.tickId, scope.workspacePath)
      return { ok: true, error: null, sessionId: 'vendor-sid' }
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsA)
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('disposes the round token even when fallback dispatch pass rejects', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'driver blew up',
      sessionId: null,
    })
    const workflow = await import('./workflow.js')
    vi.mocked(workflow.runQueueSchedulingDispatchPass).mockRejectedValueOnce(
      new Error('persist failed'),
    )
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await expect(runSchedulingAgentRound(wsA)).rejects.toThrow('persist failed')
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('disposes when relay fails before the driver (cursor_cli_missing)', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsA)
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('disposes when the driver reports an error', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'driver blew up',
      sessionId: 'partial-sid',
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsA)
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('disposes on wall-clock timeout / cancel outcome', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'wall_clock_timeout',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsA)
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('does not revoke another workspace binding when one round fails', async () => {
    const keeper = innerMcp.bind({
      workspacePath: wsA,
      sessionId: 'keeper',
      tickId: 'keeper-tick',
    })
    const keeperToken = tokenOf(keeper.servers.c3.url)
    expect(await probeToken(keeperToken)).not.toBe(404)

    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsB)

    expect(await probeToken('round-token-2')).toBe(404)
    expect(await probeToken(keeperToken)).not.toBe(404)
    keeper.dispose()
  })

  it('returns to the baseline binding count after two consecutive start failures', async () => {
    const keeper = innerMcp.bind({
      workspacePath: wsA,
      sessionId: 'keeper',
      tickId: 'keeper-tick',
    })
    const keeperToken = tokenOf(keeper.servers.c3.url)
    expect(await probeToken(keeperToken)).not.toBe(404)

    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(wsA)
    await runSchedulingAgentRound(wsA)

    expect(await probeToken('round-token-2')).toBe(404)
    expect(await probeToken('round-token-3')).toBe(404)
    expect(await probeToken(keeperToken)).not.toBe(404)
    keeper.dispose()
  })
})
