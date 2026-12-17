/**
 * Interactive host/port resolution for `c3 install`.
 *
 * The flags stay the non-interactive path: when both `--host` and `--port` are
 * supplied the caller skips this module entirely. When either is omitted, the
 * user is asked for both in order, with the given flag (or the fixed default)
 * shown as the value Enter accepts, then sees the final host/port summary and
 * must type `Y`/`y` to install. Any other answer — including Enter — cancels.
 */
import { createInterface } from 'node:readline'

/** Minimal stdin/stdout surface, injectable so the flow is testable. */
export interface InstallPromptIO {
  /** Show `promptText` and resolve with one input line, or null on EOF. */
  ask(promptText: string): Promise<string | null>
  /** Write non-prompt output (summary lines, validation errors). */
  print(text: string): void
}

/** A live prompt session; always close it when the install action ends. */
export interface InstallPromptSession {
  io: InstallPromptIO
  close(): void
}

/** Inputs for the interactive install flow. */
export interface InstallPromptParams {
  /** `--host` value, if supplied on the command line. */
  host?: string
  /** `--port` value, if supplied on the command line. */
  port?: string
  defaultHost: string
  defaultPort: string
  io: InstallPromptIO
}

/** The confirmed host/port pair to bake into the service unit. */
export interface InstallSettings {
  host: string
  port: number
}

const MIN_PORT = 1
const MAX_PORT = 65535

/** Parse a port string, or return null when it is outside the valid TCP range. */
export function parseInstallPort(raw: string): number | null {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) return null
  return port
}

/**
 * Ask for Host then Port (both editable through their shown defaults), print
 * the final values, and require an explicit `Y`/`y` to proceed. Returns null
 * when the user cancels, answers anything other than `Y`/`y`, or EOF is reached.
 */
export async function promptInstallSettings(
  params: InstallPromptParams,
): Promise<InstallSettings | null> {
  const hostDefault = params.host?.trim() || params.defaultHost
  const portDefault = params.port?.trim() || params.defaultPort

  const hostAnswer = await params.io.ask(`Host [${hostDefault}]: `)
  if (hostAnswer === null) return null
  const host = hostAnswer.trim() || hostDefault

  let port: number | null = null
  while (port === null) {
    const portAnswer = await params.io.ask(`Port [${portDefault}]: `)
    if (portAnswer === null) return null
    const raw = portAnswer.trim() || portDefault
    port = parseInstallPort(raw)
    if (port === null) {
      params.io.print(`Invalid port '${raw}'; enter a number from ${MIN_PORT} to ${MAX_PORT}.\n`)
    }
  }

  params.io.print(`\nInstall c3 service with:\n  Host: ${host}\n  Port: ${port}\n`)
  const confirmAnswer = await params.io.ask('Confirm installation? Type Y to install: ')
  if (confirmAnswer === null || confirmAnswer.trim().toLowerCase() !== 'y') return null
  return { host, port }
}

/**
 * Wire the prompt flow to stdin/stdout via readline. Lines are buffered so
 * piped input (all answers arriving in one chunk) is not lost between asks.
 */
export function createInstallPromptSession(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): InstallPromptSession {
  const rl = createInterface({ input, output })
  const lines: string[] = []
  const waiters: Array<(line: string | null) => void> = []
  let closed = false

  rl.on('line', (line) => {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else lines.push(line)
  })
  rl.on('close', () => {
    closed = true
    while (waiters.length > 0) waiters.shift()?.(null)
  })
  // Ctrl+C abandons the install instead of leaving the prompt waiting forever.
  rl.on('SIGINT', () => rl.close())

  return {
    io: {
      ask: (promptText) => {
        if (lines.length > 0) return Promise.resolve(lines.shift() ?? null)
        if (closed) return Promise.resolve(null)
        rl.setPrompt(promptText)
        rl.prompt()
        return new Promise((resolve) => waiters.push(resolve))
      },
      print: (text) => {
        output.write(text)
      },
    },
    close: () => rl.close(),
  }
}
