import type { Context } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { RemoteMcpServer } from '../../kernel/agent/adapters/types.js'
import {
  buildQueueSchedulerTools,
  type QueueSchedulerScope,
  type QueueSchedulerToolResult,
} from '../../features/intents/queue-scheduler-tools.js'

export const QUEUE_SCHEDULER_MCP_PATH = '/internal/queue-scheduler-mcp/v1'

export type QueueSchedulerMcpBinding = QueueSchedulerScope

export interface ServedQueueSchedulerMcp {
  readonly baseUrl: string
  bind(binding: QueueSchedulerMcpBinding): {
    servers: Record<string, RemoteMcpServer>
    dispose: () => void
  }
  handler(c: Context): Promise<Response>
}

interface Entry {
  transport: WebStandardStreamableHTTPServerTransport
  server: McpServer
  ready: Promise<void>
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false
  return LOOPBACK.has(address) || address.startsWith('127.')
}

export function createQueueSchedulerMcp(
  origin: string,
  makeToken: () => string = () => crypto.randomUUID(),
): ServedQueueSchedulerMcp {
  const baseUrl = `${origin.replace(/\/$/, '')}${QUEUE_SCHEDULER_MCP_PATH}`
  const entries = new Map<string, Entry>()

  return {
    baseUrl,
    bind(binding) {
      const token = makeToken()
      const server = new McpServer({ name: 'c3', version: '1.0.0' })
      const tools = buildQueueSchedulerTools(binding)
      for (const t of tools) {
        server.registerTool(
          t.name,
          { description: t.description, inputSchema: t.inputSchema },
          async (args) => toCallResult(await t.handler(args)),
        )
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
      })
      const ready = server.connect(transport)
      entries.set(token, { transport, server, ready })
      return {
        servers: {
          c3: {
            type: 'http',
            url: `${baseUrl}?token=${token}`,
            enabledTools: tools.map((t) => t.name),
          },
        },
        dispose: () => {
          const entry = entries.get(token)
          if (!entry) return
          entries.delete(token)
          void entry.transport.close()
          void entry.server.close()
        },
      }
    },
    async handler(c) {
      const remote = getConnInfo(c).remote.address
      if (!isLoopback(remote)) {
        return c.json({ error: 'queue scheduler MCP is loopback-only' }, 403)
      }
      const token = c.req.query('token') ?? ''
      const entry = entries.get(token)
      if (!entry) return c.json({ error: 'unknown or expired scheduler-MCP token' }, 404)
      await entry.ready
      return entry.transport.handleRequest(c.req.raw)
    },
  }
}

function toCallResult(result: QueueSchedulerToolResult) {
  return { content: result.content, isError: result.isError }
}
