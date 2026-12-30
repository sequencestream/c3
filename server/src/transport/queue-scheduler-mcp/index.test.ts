/**
 * Queue-scheduler MCP HTTP route: loopback gate, bind/dispose lifecycle, 404 after dispose.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import {
  createQueueSchedulerMcp,
  QUEUE_SCHEDULER_MCP_PATH,
  isLoopback,
  type ServedQueueSchedulerMcp,
} from './index.js'

describe('isLoopback', () => {
  it.each([
    ['127.0.0.1', true],
    ['::1', true],
    ['::ffff:127.0.0.1', true],
    ['127.0.0.5', true],
    ['192.168.1.2', false],
    ['', false],
  ])('%s ⇒ %s', (addr, expected) => {
    expect(isLoopback(addr === '' ? undefined : addr)).toBe(expected)
  })
})

describe('queue scheduler MCP HTTP route', () => {
  const scope = {
    signal: new AbortController().signal,
    submit: () => {},
    history: [],
    snapshot: {
      tracked: true,
      actions: [],
      recoverMerge: false,
      intervalSeconds: 60,
      nextRetryInSeconds: null,
      mergeIntentId: null,
      blocked: [],
    },
  }
  let server: ServerType
  let port: number
  let schedulerMcp: ServedQueueSchedulerMcp

  const jsonHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }

  const routeUrl = (token: string): URL =>
    new URL(`http://127.0.0.1:${port}${QUEUE_SCHEDULER_MCP_PATH}?token=${token}`)

  const tokenOf = (url: string): string => new URL(url).searchParams.get('token') ?? ''

  const initializeBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {},
  })

  beforeAll(async () => {
    schedulerMcp = createQueueSchedulerMcp('http://127.0.0.1')
    const app = new Hono()
    app.all(QUEUE_SCHEDULER_MCP_PATH, (c) => schedulerMcp.handler(c))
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

  it('rejects an unknown token with 404', async () => {
    const r = await fetch(routeUrl('nope'), {
      method: 'POST',
      headers: jsonHeaders,
      body: initializeBody,
    })
    expect(r.status).toBe(404)
  })

  it('binds a c3 http descriptor with the scheduler tool allowlist', () => {
    const binding = schedulerMcp.bind(scope)
    try {
      expect(binding.servers.c3.type).toBe('http')
      expect(binding.servers.c3.url).toContain('token=')
      expect(binding.servers.c3.enabledTools).toEqual([
        'get_queue_state',
        'get_scheduling_history',
        'submit_scheduling_plan',
        'sleep_until_next_check',
      ])
    } finally {
      binding.dispose()
    }
  })

  it('dispose evicts the token: the same URL 404s afterward', async () => {
    const binding = schedulerMcp.bind(scope)
    const token = tokenOf(binding.servers.c3.url)
    const live = await fetch(routeUrl(token), {
      method: 'POST',
      headers: jsonHeaders,
      body: initializeBody,
    })
    expect(live.status).not.toBe(404)

    binding.dispose()
    expect(() => binding.dispose()).not.toThrow()

    const gone = await fetch(routeUrl(token), {
      method: 'POST',
      headers: jsonHeaders,
      body: initializeBody,
    })
    expect(gone.status).toBe(404)
  })
})
