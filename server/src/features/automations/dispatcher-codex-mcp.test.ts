/**
 * Codex automation → c3 MCP bridge (dispatcher lifecycle). The Codex `llm_prompt`
 * branch mounts the loopback HTTP automation MCP route ONLY when the automation
 * explicitly selects a `mcp__c3__*` tool, hands `driver.start` the `c3` HTTP
 * descriptor with the FULL enabledTools list, and disposes the per-execution token
 * on every terminal path (success, driver throw, message-iteration throw) so no
 * token leaks — mirroring the Claude branch's mount opt-in.
 *
 * The served route is faked via `setAutomationHttpMcp` so we can assert bind /
 * dispose call counts and capture what `driver.start` received; everything the
 * dispatcher touches around the driver is mocked so no network / child process runs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../state.js', () => ({
  resolveWorkspaceRoot: (id: string) => id,
  resolveRegisteredWorkspaceRoot: (id: string) => id,
  pathToName: (p: string) => p,
  workspaceNameFor: (value: string) => value,
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => (async function* () {})() }))

vi.mock('../../kernel/config/index.js', () => ({
  loadSettings: () => ({ agents: [{ id: 'agent-codex', enabled: true, vendor: 'codex' }] }),
}))
const launchForAgentMock = vi.hoisted(() => ({
  fn: (_agent?: unknown) => ({ model: 'test-model', envOverrides: {} }),
}))
const freezeSessionAgentMock = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../kernel/agent-config/index.js', () => ({
  launchForAgent: (a: unknown) => launchForAgentMock.fn(a),
  setAgentEnabled: () => true,
  freezeSessionAgent: (...args: unknown[]) => freezeSessionAgentMock.fn(...args),
}))
vi.mock('../../kernel/infra/child-env.js', () => ({
  buildChildEnv: () => ({}),
  findClaudeExecutable: () => undefined,
}))
vi.mock('./store.js', () => ({
  getWorkspaceMcpConfig: () => ({ mcpServers: {}, denylist: [] }),
  isAgentQuotaRecoveryConfig: () => false,
}))
const upsertAutomationRowMock = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../sessions/session-metadata-store.js', () => ({
  upsertAutomationExecutionRow: (input: unknown) => upsertAutomationRowMock.fn(input),
}))

const codexStart = vi.hoisted(() => ({
  fn: (_o: unknown): Promise<unknown> => Promise.resolve({}),
}))
// The dispatcher now reaches codex through the NEUTRAL adapter registry, which
// pulls the adapter factory, the pure policy->grid mapping and the credential
// bridge from this module. Keep the real grid mapping and swap only the adapter
// factory + credential bridge, so the mock surface matches the neutral entry.
vi.mock('../../kernel/agent/adapters/codex/index.js', async (importActual) => {
  const actual = await importActual<typeof import('../../kernel/agent/adapters/codex/index.js')>()
  return {
    ...actual,
    createCodexAdapter: () => ({ driver: { start: (o: unknown) => codexStart.fn(o) } }),
    resolveCodexGhTokenEnv: (o?: Record<string, string>) => ghBridge.fn(o),
  }
})

// Stub the host `gh` credential bridge so no real `gh auth token` spawns; it injects
// a deterministic token so the link test can assert the resolved override reaches
// driver.start.
const ghBridge = vi.hoisted(() => ({
  fn: vi.fn((o?: Record<string, string>) =>
    Promise.resolve({ ...(o ?? {}), GH_TOKEN: 'bridged-gh' }),
  ),
}))
vi.mock('../../kernel/agent/adapters/codex/gh-token.js', () => ({
  resolveCodexGhTokenEnv: (o?: Record<string, string>) => ghBridge.fn(o),
}))

import type { Automation } from '@ccc/shared/protocol'
import { NETWORK_ACCESS_TOOL } from '@ccc/shared/protocol'
import type {
  AutomationMcpBinding,
  ServedAutomationMcp,
} from '../../transport/automation-mcp/index.js'
import { execute, setAutomationHttpMcp } from './dispatcher.js'

const SID = 'codex-automation-session'
const FULL_TOOLS = [
  'find_intents',
  'view_intent',
  'find_deliveries',
  'view_delivery',
  'save_intent_directly',
  'publish_event',
  'find_discussions',
  'view_discussion',
  'start_discussion',
  'continue_discussion',
]

/** A fake served route recording bind / dispose calls + the binding it saw. */
function fakeRoute(): {
  route: ServedAutomationMcp
  binds: AutomationMcpBinding[]
  disposeCalls: () => number
} {
  const binds: AutomationMcpBinding[] = []
  let disposed = 0
  const route: ServedAutomationMcp = {
    baseUrl: 'http://127.0.0.1/internal/automation-mcp/v1',
    bind(binding) {
      binds.push(binding)
      return {
        servers: {
          c3: {
            type: 'http',
            url: `http://127.0.0.1/internal/automation-mcp/v1?token=tok-${binds.length}`,
            enabledTools: FULL_TOOLS,
          },
        },
        dispose: () => {
          disposed++
        },
      }
    },
    handler: async () => new Response(null, { status: 404 }),
  }
  return { route, binds, disposeCalls: () => disposed }
}

/** Base codex LLM automation; override per test. */
function codexAutomation(over: Partial<Automation> = {}): Automation {
  return {
    id: 'auto-codex',
    type: 'llm',
    workspaceName: '/ws',
    agentId: 'agent-codex',
    vendor: 'codex',
    mode: { sandboxMode: 'workspace-write', approvalPolicy: 'never' },
    config: { prompt: 'do a codex thing' },
    ...over,
  } as unknown as Automation
}

/** A codex run that emits one text block and completes. */
function successfulRun(): unknown {
  return {
    sessionId: async () => SID,
    messages: async function* () {
      yield { blocks: [{ type: 'text', text: 'codex done' }] }
    },
  }
}

afterEach(() => {
  setAutomationHttpMcp(null)
  vi.clearAllMocks()
})

describe('codex automation MCP bridge — mount opt-in', () => {
  it('resumes the native thread and propagates cancellation while the driver is active', async () => {
    const controller = new AbortController()
    let start: { resume?: string; signal: AbortSignal } | undefined
    codexStart.fn = (o) => {
      start = o as typeof start
      controller.abort()
      return Promise.resolve(successfulRun())
    }
    const patches: Record<string, unknown>[] = []
    await execute(
      codexAutomation({ toolAllowlist: [] }),
      'scheduler',
      (_id, p) => patches.push(p),
      undefined,
      { resumeSessionId: SID, signal: controller.signal },
    )
    expect(start?.resume).toBe(SID)
    expect(start?.signal.aborted).toBe(true)
    expect(patches.at(-1)?.status).toBe('failed')
  })

  it('does NOT bind and passes no c3 mcpServers when no c3 tool is selected', async () => {
    const { route, binds } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(codexAutomation({ toolAllowlist: ['Read', 'Grep'] }), 'log-1', () => {})

    expect(binds).toHaveLength(0)
    expect(startArg?.mcpServers).toBeUndefined()
  })

  it('binds and hands driver.start the c3 descriptor + full enabledTools when a c3 tool is selected', async () => {
    const { route, binds, disposeCalls } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(
      codexAutomation({ toolAllowlist: ['mcp__c3__start_discussion'] }),
      'log-2',
      () => {},
    )

    expect(binds).toHaveLength(1)
    expect(binds[0]).toEqual({ workspacePath: '/ws', executionId: 'log-2' })
    const mcpServers = startArg?.mcpServers as
      Record<string, { type: string; url: string; enabledTools: string[] }> | undefined
    expect(Object.keys(mcpServers ?? {})).toEqual(['c3_log-2'])
    expect(mcpServers?.['c3_log-2'].type).toBe('http')
    expect(mcpServers?.['c3_log-2'].url).toContain('token=')
    expect(mcpServers?.['c3_log-2'].enabledTools).toEqual(FULL_TOOLS)
    expect(disposeCalls()).toBe(1)
  })

  it('uses a fresh MCP config identity for each Codex execution', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    const seen: string[] = []
    codexStart.fn = (options) => {
      seen.push(...Object.keys((options as { mcpServers?: object }).mcpServers ?? {}))
      return Promise.resolve(successfulRun())
    }

    await execute(
      codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }),
      'relay:first',
      () => {},
    )
    await execute(
      codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }),
      'relay:second',
      () => {},
    )

    expect(seen).toEqual(['c3_relay_first', 'c3_relay_second'])
  })
})

describe('codex automation session binding — projection AND session→agent fact', () => {
  it("freezes the fact on the automation's own agent, after the projection row", async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    codexStart.fn = () => Promise.resolve(successfulRun())

    await execute(codexAutomation(), 'log-bind-1', () => {})

    // Projection row first (it carries session_kind='automation' + its owner), so the
    // bind hook's INSERT OR IGNORE cannot replace it with a plain work row.
    expect(upsertAutomationRowMock.fn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, workspacePath: '/ws' }),
    )
    expect(upsertAutomationRowMock.fn.mock.invocationCallOrder[0]).toBeLessThan(
      freezeSessionAgentMock.fn.mock.invocationCallOrder[0],
    )
    // The fact is what `resolveSessionVendor` reads: without it a codex automation
    // renders as the DEFAULT agent's vendor in the title bar / status bar.
    expect(freezeSessionAgentMock.fn).toHaveBeenCalledWith(SID, SID, 'agent-codex', '/ws', 'host')
  })

  it('skips the freeze when the automation carries no agent id', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    codexStart.fn = () => Promise.resolve(successfulRun())

    // No agentId ⇒ dispatch fails before any run; nothing is bound, and in particular
    // no fact is frozen onto whatever the default agent happens to be.
    await execute(codexAutomation({ agentId: undefined }), 'log-bind-2', () => {})

    expect(freezeSessionAgentMock.fn).not.toHaveBeenCalled()
  })
})

describe('codex automation — network-access pseudo-entry passthrough', () => {
  it('passes networkAccess:true when selected in a workspace-write sandbox', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(
      codexAutomation({
        mode: { sandboxMode: 'workspace-write', approvalPolicy: 'never' },
        toolAllowlist: ['Read', NETWORK_ACCESS_TOOL],
      }),
      'log-net-1',
      () => {},
    )

    expect(startArg?.networkAccess).toBe(true)
  })

  it('omits networkAccess when the pseudo-entry is not selected', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(
      codexAutomation({
        mode: { sandboxMode: 'workspace-write', approvalPolicy: 'never' },
        toolAllowlist: ['Read', 'Grep'],
      }),
      'log-net-2',
      () => {},
    )

    expect(startArg?.networkAccess).toBeUndefined()
  })

  it('omits networkAccess for a read-only sandbox even when selected', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(
      codexAutomation({
        mode: { sandboxMode: 'read-only', approvalPolicy: 'never' },
        toolAllowlist: [NETWORK_ACCESS_TOOL],
      }),
      'log-net-3',
      () => {},
    )

    expect(startArg?.networkAccess).toBeUndefined()
  })
})

describe('codex automation — vendor-private policy + explicit authorization', () => {
  it('passes the exact stored policy through vendorContext (no lossy grid round trip)', async () => {
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    const policy = { sandboxMode: 'workspace-write', approvalPolicy: 'never' } as const
    await execute(codexAutomation({ mode: policy }), 'log-write', () => {})

    // The neutral options carry the policy in the vendor-private bag, and the
    // explicit marker only when the user actually selected full access.
    expect(startArg?.vendorContext).toEqual({ codexPolicy: policy })
    expect(startArg?.explicitFullAccess).toBeUndefined()
    // The git-write behaviour is preserved: a `never-ask` automation under
    // workspace-write still reaches the driver on the writable grid, where the
    // codex adapter compensates by adding the git common dir.
    expect(startArg?.actionMode).toBe('build')
    expect(startArg?.toolGate).toBe('never-ask')
  })

  it('lifts explicitFullAccess only when the stored policy records it', async () => {
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    const policy = {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      explicitFullAccess: true,
    } as const
    await execute(codexAutomation({ mode: policy }), 'log-full-access', () => {})

    expect(startArg?.explicitFullAccess).toBe(true)
    expect(startArg?.vendorContext).toEqual({ codexPolicy: policy })
  })
})

describe('codex automation — gh token bridge', () => {
  it('resolves the host gh credential and hands driver.start the injected envOverrides', async () => {
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(codexAutomation({ toolAllowlist: ['Read'] }), 'log-gh', () => {})

    // launchForAgent is mocked to yield `envOverrides: {}`; the bridge receives it
    // and appends GH_TOKEN, which must flow through to the codex driver.
    expect(ghBridge.fn).toHaveBeenCalledWith({})
    expect(startArg?.envOverrides).toEqual({ GH_TOKEN: 'bridged-gh' })
  })
})

describe('codex automation MCP bridge — dispose on every terminal path', () => {
  it('disposes after a successful run', async () => {
    const { route, disposeCalls } = fakeRoute()
    setAutomationHttpMcp(route)
    codexStart.fn = () => Promise.resolve(successfulRun())

    await execute(codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }), 'log-3', () => {})
    expect(disposeCalls()).toBe(1)
  })

  it('disposes when driver.start throws', async () => {
    const { route, disposeCalls } = fakeRoute()
    setAutomationHttpMcp(route)
    codexStart.fn = () => Promise.reject(new Error('driver blew up'))

    const updates: Record<string, unknown>[] = []
    await execute(
      codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }),
      'log-4',
      (_id, patch) => updates.push(patch),
    )
    expect(updates.at(-1)?.status).toBe('failed')
    expect(disposeCalls()).toBe(1)
  })

  it('disposes when message iteration throws mid-run', async () => {
    const { route, disposeCalls } = fakeRoute()
    setAutomationHttpMcp(route)
    codexStart.fn = () =>
      Promise.resolve({
        sessionId: async () => SID,
        messages: async function* () {
          yield { blocks: [{ type: 'text', text: 'partial' }] }
          throw new Error('stream blew up')
        },
      })

    const updates: Record<string, unknown>[] = []
    await execute(
      codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }),
      'log-5',
      (_id, patch) => updates.push(patch),
    )
    expect(updates.at(-1)?.status).toBe('failed')
    expect(disposeCalls()).toBe(1)
  })

  it('does not bind or dispose when the route is unconfigured (c3 selected but no route)', async () => {
    setAutomationHttpMcp(null)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(codexAutomation({ toolAllowlist: ['mcp__c3__find_intents'] }), 'log-6', () => {})
    // No route → no crash, and no c3 descriptor handed to the driver.
    expect(startArg?.mcpServers).toBeUndefined()
  })
})

describe('codex automation — capability passthrough (2026-08-08-013)', () => {
  afterEach(() => {
    launchForAgentMock.fn = () => ({ model: 'test-model', envOverrides: {} })
  })

  it('threads contextWindow/maxOutputTokens from launchForAgent into driver.start', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }
    // The agent config carries capability fields ⇒ launchForAgent yields them.
    launchForAgentMock.fn = () => ({
      model: 'deepseek-v4-flash',
      envOverrides: {},
      relayCandidates: [
        {
          baseUrl: 'https://api.deepseek.com',
          apiKey: 'sk',
          model: 'deepseek-v4-flash',
          wireApi: 'chat',
        },
      ],
      contextWindow: 65536,
      maxOutputTokens: 8192,
    })

    await execute(codexAutomation({ toolAllowlist: ['Read'] }), 'log-caps-1', () => {})

    expect(startArg?.contextWindow).toBe(65536)
    expect(startArg?.maxOutputTokens).toBe(8192)
  })

  it('omits the capability fields when launchForAgent returns none', async () => {
    const { route } = fakeRoute()
    setAutomationHttpMcp(route)
    let startArg: Record<string, unknown> | undefined
    codexStart.fn = (o) => {
      startArg = o as Record<string, unknown>
      return Promise.resolve(successfulRun())
    }

    await execute(codexAutomation({ toolAllowlist: ['Read'] }), 'log-caps-2', () => {})

    expect(startArg?.contextWindow).toBeUndefined()
    expect(startArg?.maxOutputTokens).toBeUndefined()
  })
})
