/** Exercise the whole scheduler → relay → dispatcher → HTTP MCP → SQLite path.
 * Only the vendor and installation-specific configuration are simulated. */
import { expect, it, vi } from 'vitest'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  createQueueSchedulerMcp,
  QUEUE_SCHEDULER_MCP_PATH,
} from '../../transport/queue-scheduler-mcp/index.js'
import { resetDbForTests } from '../../kernel/infra/db.js'
import { removeRuntime } from '../../runs.js'
import { getByC3Id, resetStoreForTests } from '../sessions/session-metadata-store.js'
import { resetQueueStoreForTests, setQueueControl } from './queue-store.js'
import { wireQueueSchedulerMcp } from './queue-scheduler-session.js'
import { QueueSchedulerSession } from './queue-scheduler.js'
import { isSchedulerConversation } from './queue-scheduler-store.js'

const agent = vi.hoisted(() => ({ vendor: 'claude', enabled: true, id: 'test-agent' }))
const sdk = vi.hoisted(() => vi.fn())
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk }))
vi.mock('../sessions/agent-target.js', () => ({
  sessionAgentTargetForRole: () => ({ ok: true, target: { agent } }),
}))
vi.mock('../../kernel/config/index.js', () => ({
  getQueueSchedulerRoundMs: () => 100,
  loadSettings: () => ({ agents: [agent] }),
}))
vi.mock('../../state.js', () => ({
  workspaceNameFor: () => 'test',
  resolveWorkspaceRoot: () => '/ws',
  resolveRegisteredWorkspaceRoot: () => '/ws',
  pathToName: () => 'test',
}))
vi.mock('../../kernel/agent-config/index.js', () => ({
  launchForAgent: () => ({ envOverrides: {} }),
  bindClaudeRelay: () => null,
  freezeSessionAgent: () => {},
  unbindRelay: () => {},
}))
vi.mock('../../kernel/infra/child-env.js', () => ({
  buildChildEnv: () => ({}),
  findClaudeExecutable: () => undefined,
}))
vi.mock('../automations/store.js', () => ({
  getWorkspaceMcpConfig: () => ({ mcpServers: { other: {} } }),
  isAgentQuotaRecoveryConfig: () => false,
}))

it('wakes automatically into the same native conversation with a fresh scoped MCP token', async () => {
  vi.stubEnv('C3_DB_PATH', ':memory:')
  resetDbForTests()
  resetStoreForTests()
  resetQueueStoreForTests()
  const native = 'vendor-conversation'
  const app = new Hono()
  let ready!: () => void
  const listening = new Promise<void>((r) => {
    ready = r
  })
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
    const route = createQueueSchedulerMcp('http://127.0.0.1:' + info.port)
    app.all(QUEUE_SCHEDULER_MCP_PATH, (c) => route.handler(c))
    wireQueueSchedulerMcp(route)
    ready()
  })
  const dispatch = vi.fn(() => ['merge_prs A'])
  const scheduler = new QueueSchedulerSession('/ws', {
    inspect: () => ({
      tracked: true,
      actions: [],
      blocked: [],
      recoverMerge: false,
      intervalSeconds: 60,
      nextRetryInSeconds: null,
      mergeIntentId: 'a',
    }),
    dispatch,
    publish: () => {},
  })
  try {
    await listening
    const errors: unknown[] = []
    sdk.mockImplementation(async function* ({ options }) {
      yield { type: 'system', session_id: native }
      const client = new Client({ name: 'scheduler-test', version: '1' })
      try {
        expect(Object.keys(options.mcpServers)).toEqual(['c3'])
        expect(options.tools).toEqual([])
        expect((await options.canUseTool('Bash', {})).behavior).toBe('deny')
        await client.connect(new StreamableHTTPClientTransport(new URL(options.mcpServers.c3.url)))
        async function call(name: string, args: Record<string, unknown> = {}) {
          expect((await options.canUseTool('mcp__c3__' + name, args)).behavior).toBe('allow')
          const result = await client.callTool({ name, arguments: args })
          expect(result.isError).not.toBe(true)
        }
        await call('get_queue_state')
        await call('submit_scheduling_plan', { mergeIntentId: 'a' })
        await call('sleep_until_next_check', { reason: 'wait for review' })
      } catch (err) {
        errors.push(err)
      } finally {
        await client.close()
      }
      yield { type: 'result', subtype: 'success', session_id: native }
    })
    expect(
      setQueueControl('/ws', { state: 'running', forceSkipped: [], startedAt: Date.now() }),
    ).toBe(true)
    scheduler.sync('running', true)
    await vi.waitFor(() => expect(dispatch.mock.calls.length).toBeGreaterThanOrEqual(2), {
      interval: 10,
      timeout: 3000,
    })
    scheduler.dispose()
    expect(errors).toEqual([])
    expect(dispatch.mock.calls.slice(0, 2)).toEqual([['a'], ['a']])
    const [first, next] = sdk.mock.calls.map(([o]) => o.options)
    expect(first.resume).toBeUndefined()
    expect(next.resume).toBe(native)
    expect(next.mcpServers.c3.url).not.toBe(first.mcpServers.c3.url)
    expect((await fetch(first.mcpServers.c3.url)).status).toBe(404)
    const { mintC3SessionId } = await import('../../kernel/agent/session/accessor.js')
    const id = mintC3SessionId({ vendor: 'claude', vendorSessionId: native })
    expect(getByC3Id(id)).toMatchObject({
      sessionKind: 'tool',
      vendorSessionId: native,
      agentId: agent.id,
    })
    expect(isSchedulerConversation(id)).toBe(true)
  } finally {
    scheduler.dispose()
    wireQueueSchedulerMcp(null)
    server.close()
    removeRuntime(native)
    resetStoreForTests()
    resetQueueStoreForTests()
    resetDbForTests()
    vi.unstubAllEnvs()
  }
})
