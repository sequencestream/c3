/**
 * Claude Agent SDK 0.3.318 → 0.3.336 compatibility boundaries (upgrade 留痕).
 *
 * Pins what this window changed for c3 — and what it did NOT:
 *
 *  - **0.3.333 `mcpServersDelivery` default `'initialize'`** — c3 loopback HTTP
 *    `mcpServers` must stay on explicit `'argv'` until managed Claude Code ≥ 2.1.326.
 *  - **0.3.332 `Query.setPermissionMode()` non-void** — `RunHandle` stays
 *    `Promise<void>`; the SDK response is awaited and discarded.
 *  - **0.3.327 validation** — robot gate `hooks.PreToolUse` remains an array.
 *  - **0.3.335 Interrupt / unknown frames** — unmapped SDK messages must not
 *    duplicate `turn_end` or leak to wire (same rule as `session_writes_lost`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerToClient } from '@ccc/shared/protocol'
import type { RunHandle } from './kernel/agent/index.js'

const sdk = vi.hoisted(() => ({
  streams: [] as Array<Array<Record<string, unknown>>>,
  options: [] as Array<Record<string, unknown>>,
  setPermissionModeResponses: [] as Array<unknown>,
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (arg: { options?: Record<string, unknown> }) => {
    sdk.options.push(arg.options ?? {})
    const steps = sdk.streams.shift() ?? []
    return {
      async *[Symbol.asyncIterator]() {
        for (const s of steps) yield s
      },
      interrupt: () => Promise.resolve(),
      setPermissionMode: () =>
        Promise.resolve(
          sdk.setPermissionModeResponses.shift() ?? {
            type: 'control_response',
            subtype: 'set_permission_mode',
          },
        ),
      supportedCommands: async () => [],
    }
  },
}))

vi.mock('./kernel/run/internal-run.js', () => ({
  beginInternalRun: () => ({
    bind: () => {},
    settle: () => {},
    fail: () => {},
  }),
}))

vi.mock('./sessions.js', () => ({
  addToolSession: () => {},
}))

vi.mock('./state.js', () => ({
  resolveWorkspaceRoot: (id: string) => id,
  resolveRegisteredWorkspaceRoot: (id: string) => id,
  pathToName: (p: string) => p,
  workspaceNameFor: (value: string) => value,
}))

vi.mock('./kernel/config/index.js', () => ({
  loadSettings: () => ({
    agents: [{ id: 'agent-1', enabled: true, vendor: 'claude' }],
  }),
}))

vi.mock('./kernel/agent-config/index.js', () => ({
  launchForAgent: () => ({ model: 'test-model', envOverrides: {} }),
  setAgentEnabled: () => true,
  bindClaudeRelay: () => null,
  unbindRelay: () => {},
  freezeSessionAgent: () => undefined,
}))

vi.mock('./kernel/infra/child-env.js', () => ({
  buildChildEnv: () => ({}),
  findClaudeExecutable: () => undefined,
}))

vi.mock('./features/automations/store.js', () => ({
  getWorkspaceMcpConfig: () => ({ mcpServers: {}, denylist: [] }),
  isAgentQuotaRecoveryConfig: () => false,
}))

vi.mock('./features/sessions/session-metadata-store.js', () => ({
  upsertAutomationExecutionRow: () => undefined,
}))

vi.mock('./kernel/agent/adapters/codex/index.js', async (importActual) => {
  const actual = await importActual<typeof import('./kernel/agent/adapters/codex/index.js')>()
  return {
    ...actual,
    createCodexAdapter: () => ({ driver: { start: () => Promise.resolve({}) } }),
  }
})

import type { Automation } from '@ccc/shared/protocol'
import { runClaude } from './kernel/agent/index.js'
import { execute, setAutomationHttpMcp } from './features/automations/dispatcher.js'
import type { ServedAutomationMcp } from './transport/automation-mcp/index.js'

const init = (extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'init',
  session_id: 'sid-0336',
  ...extra,
})
const assistantText = (text: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
})
const result = (extra: Record<string, unknown> = {}) => ({ type: 'result', ...extra })

async function runTurn(overrides: Record<string, unknown> = {}): Promise<ServerToClient[]> {
  const events: ServerToClient[] = []
  await runClaude({
    prompt: 'do the thing',
    cwd: '/tmp',
    workspacePath: '/tmp',
    signal: new AbortController().signal,
    permissionMode: 'default',
    send: (m) => events.push(m),
    ...overrides,
  })
  return events
}

beforeEach(() => {
  sdk.streams = []
  sdk.options = []
  sdk.setPermissionModeResponses = []
})

describe('0.3.333 mcpServersDelivery — explicit argv for loopback HTTP mcpServers', () => {
  it('runClaude passes mcpServers and mcpServersDelivery argv when c3 MCP is bound', async () => {
    sdk.streams.push([init(), assistantText('ok'), result()])
    await runTurn({
      bindMcp: () => ({
        servers: {
          c3: {
            type: 'http',
            url: 'http://127.0.0.1:1/internal/intent-mcp/v1?token=t',
            enabledTools: ['find_intents'],
          },
        },
        dispose: () => {},
      }),
    })

    expect(sdk.options[0].mcpServersDelivery).toBe('argv')
    const servers = sdk.options[0].mcpServers as Record<string, Record<string, unknown>>
    expect(servers.c3.type).toBe('http')
  })

  it('runClaude omits mcpServersDelivery when no MCP is bound', async () => {
    sdk.streams.push([init(), assistantText('ok'), result()])
    await runTurn()
    expect(sdk.options[0]).not.toHaveProperty('mcpServersDelivery')
    expect(sdk.options[0]).not.toHaveProperty('mcpServers')
  })

  it('automation claude execute passes mcpServersDelivery argv when c3 MCP is selected', async () => {
    const route: ServedAutomationMcp = {
      baseUrl: 'http://127.0.0.1/internal/automation-mcp/v1',
      bind: () => ({
        servers: {
          c3: {
            type: 'http',
            url: 'http://127.0.0.1:1/automation-mcp?token=t',
            enabledTools: ['find_intents'],
          },
        },
        dispose: () => {},
      }),
      handler: async () => new Response(null, { status: 404 }),
    }
    setAutomationHttpMcp(route)

    const before = sdk.options.length
    sdk.streams.push([
      { type: 'system', subtype: 'init', session_id: 'auto-sid' },
      result({ subtype: 'success' }),
    ])
    const automation = {
      id: 'auto-mcp',
      type: 'llm',
      workspaceName: '/ws',
      agentId: 'agent-1',
      vendor: 'claude',
      mode: 'default',
      config: { prompt: 'list intents' },
      toolAllowlist: ['mcp__c3__find_intents'],
    } as unknown as Automation
    await execute(automation, 'log-mcp-argv', () => undefined)

    expect(sdk.options.length).toBeGreaterThan(before)
    const opts = sdk.options[sdk.options.length - 1]
    expect(opts.mcpServersDelivery).toBe('argv')
    expect(opts.mcpServers).toBeDefined()
  })
})

describe('0.3.332 setPermissionMode — RunHandle stays void', () => {
  it('resolves when the SDK returns a control response object', async () => {
    sdk.streams.push([init(), assistantText('ok'), result()])
    let handle: RunHandle | undefined
    await runTurn({
      onStart: (h: RunHandle) => {
        handle = h
      },
    })
    expect(handle).toBeDefined()
    await expect(handle!.setPermissionMode('acceptEdits')).resolves.toBeUndefined()
  })
})

describe('0.3.327 hooks — PreToolUse remains an array on the robot gate', () => {
  it('robot gate hands hooks.PreToolUse as an array', async () => {
    sdk.streams.push([init(), assistantText('ok'), result()])
    await runTurn({ gate: 'robot', robotRoot: '/tmp/robot-root' })

    const hooks = sdk.options[0].hooks as Record<string, unknown>
    expect(Array.isArray(hooks.PreToolUse)).toBe(true)
    expect((hooks.PreToolUse as unknown[]).length).toBeGreaterThan(0)
  })
})

describe('0.3.335 Interrupt and unknown frames — no duplicate turn_end', () => {
  it('ignores Interrupt-related system frames without wire leakage or extra turn_end', async () => {
    sdk.streams.push([
      init(),
      { type: 'system', subtype: 'interrupt', message: 'user interrupted' },
      assistantText('recovered'),
      result({ subtype: 'success' }),
    ])
    const events = await runTurn()

    expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1)
    expect(JSON.stringify(events).includes('interrupt')).toBe(false)
  })

  it('ignores an unknown top-level frame after result adjunct frames', async () => {
    sdk.streams.push([
      init(),
      assistantText('done'),
      result({ subtype: 'success' }),
      { type: 'system', subtype: 'session_writes_lost', message: 'buffers lost' },
      { type: 'sdk_interrupt_hook_probe', detail: true },
    ])
    const events = await runTurn()

    expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1)
    expect(JSON.stringify(events).includes('sdk_interrupt_hook_probe')).toBe(false)
  })
})
