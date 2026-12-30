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
import type { SchedulingTurn } from './queue-scheduler-session.js'
import { getByC3Id } from '../sessions/session-metadata-store.js'
import { mintC3SessionId } from '../../kernel/agent/session/accessor.js'
import { buildQueueSchedulerTools } from './queue-scheduler-tools.js'

const wsA = '/proj/sched-session-a'
const wsB = '/proj/sched-session-b'
vi.mock('../sessions/session-metadata-store.js', () => ({ getByC3Id: vi.fn() }))

function turn(workspacePath: string): SchedulingTurn {
  return {
    workspacePath,
    schedulerId: 'q',
    bind: vi.fn(),
    signal: new AbortController().signal,
    history: [],
    snapshot: {
      tracked: true,
      mergeIntentId: null,
      actions: [],
      recoverMerge: false,
      intervalSeconds: 60,
      nextRetryInSeconds: null,
      blocked: [],
    },
    round: {
      roundNo: 1,
      startedAt: 1,
      trigger: 'start',
      agentSessionId: null,
      finishedAt: null,
      outcome: null,
      summary: null,
      nextCheckAt: null,
      wakeReason: null,
    },
  }
}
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
    wireQueueSchedulerMcp(null)
  })

  it('reuses the bound native id on the next turn with a fresh MCP binding', async () => {
    const relay = await import('../automations/relay-session.js')
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    const first = turn(wsA)
    vi.mocked(relay.runRelaySession).mockImplementation(async (spec) => {
      spec.onSessionBound?.('vendor-sid')
      const [read, , submit, sleep] = buildQueueSchedulerTools(boundScopes.at(-1)!)
      await read.handler({})
      await submit.handler({})
      await sleep.handler({ reason: 'waiting', maxWaitSeconds: 40 })
      return { ok: true, error: null, sessionId: 'vendor-sid' }
    })
    expect(await runSchedulingAgentRound(first)).toMatchObject({ waitMs: 40000 })
    expect(await probeToken('round-token-1')).toBe(404)
    const id = mintC3SessionId({ vendor: 'cursor', vendorSessionId: 'vendor-sid' })
    expect(first.bind).toHaveBeenCalledWith(id)
    const next = turn(wsA)
    next.round.agentSessionId = id
    vi.mocked(getByC3Id).mockReturnValue({
      bound: true,
      workspacePath: wsA,
      sessionKind: 'tool',
      agentId: toolAgent.id,
      vendor: 'cursor',
      vendorSessionId: 'vendor-sid',
      state: 'alive',
    } as ReturnType<typeof getByC3Id>)
    await runSchedulingAgentRound(next)
    expect(relay.runRelaySession).toHaveBeenLastCalledWith(
      expect.objectContaining({ resumeSessionId: 'vendor-sid', signal: next.signal }),
    )
    expect(await probeToken('round-token-2')).toBe(404)
    const other = turn(wsB)
    other.round.agentSessionId = id
    await runSchedulingAgentRound(other)
    expect(vi.mocked(relay.runRelaySession).mock.calls.at(-1)![0].resumeSessionId).toBeUndefined()
  })
  it('revokes MCP on abort even before driver cleanup', async () => {
    const relay = await import('../automations/relay-session.js')
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    const controller = new AbortController()
    vi.mocked(relay.runRelaySession).mockImplementation(async () => {
      controller.abort()
      expect(await probeToken('round-token-1')).toBe(404)
      return { ok: false, error: 'cancelled', sessionId: null }
    })
    await runSchedulingAgentRound({ ...turn(wsA), signal: controller.signal })
  })
  it('disposes when relay fails before the driver (cursor_cli_missing)', async () => {
    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(turn(wsA))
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
    await runSchedulingAgentRound(turn(wsA))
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
    await runSchedulingAgentRound(turn(wsA))
    expect(await probeToken('round-token-1')).toBe(404)
  })

  it('does not revoke another workspace binding when one round fails', async () => {
    const keeper = innerMcp.bind({ ...turn(wsA), submit: vi.fn() })
    const keeperToken = tokenOf(keeper.servers.c3.url)
    expect(await probeToken(keeperToken)).not.toBe(404)

    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(turn(wsB))

    expect(await probeToken('round-token-2')).toBe(404)
    expect(await probeToken(keeperToken)).not.toBe(404)
    keeper.dispose()
  })

  it('returns to the baseline binding count after two consecutive start failures', async () => {
    const keeper = innerMcp.bind({ ...turn(wsA), submit: vi.fn() })
    const keeperToken = tokenOf(keeper.servers.c3.url)
    expect(await probeToken(keeperToken)).not.toBe(404)

    const relay = await import('../automations/relay-session.js')
    vi.mocked(relay.runRelaySession).mockResolvedValue({
      ok: false,
      error: 'cursor_cli_missing',
      sessionId: null,
    })
    const { runSchedulingAgentRound } = await import('./queue-scheduler-session.js')
    await runSchedulingAgentRound(turn(wsA))
    await runSchedulingAgentRound(turn(wsA))

    expect(await probeToken('round-token-2')).toBe(404)
    expect(await probeToken('round-token-3')).toBe(404)
    expect(await probeToken(keeperToken)).not.toBe(404)
    keeper.dispose()
  })
})
