#!/usr/bin/env node
import { Command } from 'commander'
import type { Command as CommanderCommand } from 'commander'
import { findUnknownCommand } from './cli-args.js'
import { resolve } from 'node:path'
import { DEFAULT_HOST, startServer } from './server.js'
import { setSettingsPath } from './kernel/config/index.js'
import { getDb, setDbPath } from './kernel/infra/db.js'
import {
  auditCodexSandboxPromotions,
  formatCodexSandboxAudit,
} from './features/automations/codex-sandbox-audit.js'
import { versionString } from './version.js'
import { startDaemon, type DaemonStartOptions } from './daemon.js'
import { installService, UnsupportedPlatformError } from './service-install.js'
import { createInstallPromptSession, promptInstallSettings } from './service-install-prompt.js'
import { uninstallService } from './service-uninstall.js'
import { runUpgrade, DEFAULT_REPO } from './upgrade.js'
import { runRestart } from './restart.js'
import { runUpdateAssistant, UPDATE_ASSISTANT_COMMAND } from './update-assistant.js'

const program = new Command()

program
  .name('c3')
  .description('Code Creative Center - browser UI for Claude Code with per-tool permission prompts')
  .version(versionString())

/** Options shared by `start` and `install` (the launch surface they both bake). */
interface LaunchOpts {
  port?: string
  dev: boolean
  /** `--host <address>`; unset ⇒ the server's all-interfaces default. */
  host?: string
  /** `--db <path>`; unset ⇒ `~/.c3/c3.db`. Relocates the whole c3 instance. */
  db?: string
  settings?: string
}

/**
 * Resolve the raw launch options into validated, absolute values shared by the
 * foreground `start`, the `--daemon` respawn, and the `install` unit. Exits the
 * process with a clear message on an invalid port.
 */
function resolveLaunchOptions(opts: LaunchOpts): {
  port: number
  dev: boolean
  host?: string
  dbPath?: string
  settingsPath?: string
} {
  const port = Number(opts.port ?? '3000')
  if (!Number.isFinite(port) || port <= 0) {
    console.error(`[c3] error: invalid port: ${opts.port}`)
    process.exit(1)
  }
  // Both paths are resolved to absolute so a daemon child / service unit reads the
  // SAME c3 home as this invocation (a relative path would re-resolve against the
  // child's cwd).
  const dbPath = opts.db ? resolve(opts.db) : undefined
  const settingsPath = opts.settings ? resolve(opts.settings) : undefined
  // An omitted/blank host stays undefined so exactly one place decides the
  // default (the server), instead of two that could drift apart.
  const host = opts.host?.trim() || undefined
  return { port, dev: opts.dev, host, dbPath, settingsPath }
}

program
  .command('start', { isDefault: true })
  .description('Start the local web server (default command)')
  .option('--port <number>', 'HTTP port', '3000')
  .option(
    '--host <address>',
    'interface to bind (default 0.0.0.0 — all interfaces). Use 127.0.0.1 / ::1 for loopback only; external MCP access is API-key gated',
  )
  .option('--dev', 'development mode (do not serve static frontend)', false)
  .option('--daemon', 'run in the background (detach from the terminal) and exit', false)
  .option(
    '--db <path>',
    'path to the c3 database (default ~/.c3/c3.db). Holds all configuration; its directory becomes the c3 home (logs, worktrees, sandbox)',
  )
  .option(
    '--settings <path>',
    '[deprecated] legacy settings.json to import once; configuration now lives in the database (--db)',
  )
  .action(async (opts: LaunchOpts & { daemon: boolean }, command: CommanderCommand) => {
    // Guard BEFORE any side-effecting launch step: an unsupported subcommand
    // (e.g. `c3 up`) lands here as an excess operand instead of routing to a real
    // command. Report it and exit non-zero rather than silently starting c3.
    const unknown = findUnknownCommand(command.args)
    if (unknown) {
      console.error(`[c3] error: unknown command '${unknown.unknown}'`)
      console.error("[c3] run 'c3 --help' to see the available commands")
      process.exit(1)
    }

    const { port, dev, host, dbPath, settingsPath } = resolveLaunchOptions(opts)
    // Relocate the database (and with it the c3 home) before anything opens it —
    // configuration reads are lazy, so this must land first. Done AFTER
    // resolveLaunchOptions so the daemon child gets the absolute paths too.
    if (dbPath) setDbPath(dbPath)
    if (settingsPath) setSettingsPath(settingsPath)

    if (opts.daemon) {
      // Re-spawn a detached `start` WITHOUT --daemon (never self-fork) and exit.
      const startOpts: DaemonStartOptions = { port, dev, host, dbPath, settingsPath }
      const outcome = startDaemon(startOpts)
      if (outcome.kind === 'already-running') {
        console.error(
          `[c3] already running in background (pid ${outcome.pid}); pid file: ${outcome.pidPath}`,
        )
        console.error('[c3] stop it first, or remove the stale pid file, before starting again')
        process.exit(1)
      }
      console.log(`[c3] started in background (pid ${outcome.pid})`)
      console.log(`[c3] logs: ${outcome.logPath}`)
      console.log(`[c3] pid file: ${outcome.pidPath}`)
      process.exit(0)
    }

    await startServer({ port, dev, host })
  })

program
  .command('install')
  .description('Install c3 as a per-user OS service (systemd / launchd / schtasks)')
  .option(
    '--port <number>',
    'HTTP port baked into the service unit (asks interactively when --host/--port are omitted)',
  )
  .option(
    '--host <address>',
    'interface baked into the service unit (asks interactively when --host/--port are omitted)',
  )
  .option('--dev', 'development mode (do not serve static frontend)', false)
  .option(
    '--db <path>',
    'path to the c3 database baked into the service unit (absolute; default ~/.c3/c3.db)',
  )
  .option(
    '--settings <path>',
    '[deprecated] legacy settings.json to import once, baked into the service unit',
  )
  .action(async (opts: LaunchOpts) => {
    let host = opts.host?.trim() || undefined
    let port = opts.port?.trim() || undefined
    // Both flags supplied ⇒ non-interactive. Otherwise ask for Host then Port
    // (showing the supplied flag or the default for Enter to accept) and require
    // an explicit Y/y confirmation before installing.
    if (!host || !port) {
      const session = createInstallPromptSession()
      try {
        const settings = await promptInstallSettings({
          host,
          port,
          defaultHost: DEFAULT_HOST,
          defaultPort: '3000',
          io: session.io,
        })
        if (!settings) {
          console.log('[c3] installation cancelled')
          return
        }
        host = settings.host
        port = String(settings.port)
      } finally {
        session.close()
      }
    }
    const {
      port: portNumber,
      dev,
      host: resolvedHost,
      dbPath,
      settingsPath,
    } = resolveLaunchOptions({ ...opts, host, port })
    try {
      const result = installService({
        platform: process.platform,
        execPath: process.execPath,
        scriptPath: process.argv[1],
        execArgv: process.execArgv,
        start: { port: portNumber, dev, host: resolvedHost, dbPath, settingsPath },
      })
      if (result.kind === 'register-failed') {
        const { command, status, stderr } = result
        console.error(
          `[c3] error: service registration failed: ${command.cmd} ${command.args.join(' ')} (exit ${status})`,
        )
        if (stderr.trim()) console.error(stderr.trim())
        console.error(
          `[c3] ensure '${command.cmd}' is installed and on PATH, then re-run 'c3 install'`,
        )
        process.exit(1)
      }
      console.log(`[c3] installed ${result.plan.platform} service`)
      if (result.plan.unitPath) console.log(`[c3] unit: ${result.plan.unitPath}`)
      for (const note of result.plan.notes) console.log(`[c3] ${note}`)
      process.exit(0)
    } catch (err) {
      if (err instanceof UnsupportedPlatformError) {
        console.error(`[c3] error: ${err.message}`)
        console.error(
          '[c3] supported platforms: linux (systemd), darwin (launchd), win32 (schtasks)',
        )
        console.error('[c3] run c3 with `--daemon` for a background process without an OS service')
        process.exit(1)
      }
      throw err
    }
  })

program
  .command('uninstall')
  .description('Remove the c3 per-user OS service (keeps all c3 data)')
  .action(() => {
    try {
      const result = uninstallService({ platform: process.platform })
      if (result.kind === 'not-installed') {
        console.log(`[c3] ${result.plan.notInstalledMessage}`)
        process.exit(0)
      }
      if (result.kind === 'probe-failed' || result.kind === 'unregister-failed') {
        const { command, status, stderr } = result
        const operation = result.kind === 'probe-failed' ? 'service check' : 'service removal'
        console.error(
          `[c3] error: ${operation} failed: ${command.cmd} ${command.args.join(' ')} (exit ${status})`,
        )
        if (stderr.trim()) console.error(stderr.trim())
        console.error(
          `[c3] ensure '${command.cmd}' is installed and on PATH, then re-run 'c3 uninstall'`,
        )
        process.exit(1)
      }
      console.log(`[c3] uninstalled ${result.plan.platform} service; c3 data was kept`)
      process.exit(0)
    } catch (err) {
      if (err instanceof UnsupportedPlatformError) {
        console.error(`[c3] error: ${err.message.replace("'c3 install'", "'c3 uninstall'")}`)
        console.error(
          '[c3] supported platforms: linux (systemd), darwin (launchd), win32 (schtasks)',
        )
        process.exit(1)
      }
      throw err
    }
  })

program
  .command('upgrade')
  .description('Self-update the c3 binary from the latest GitHub release (sha256-checked)')
  .option('--check', 'only check whether a newer release exists; do not download or replace', false)
  .option('--force', 'reinstall the same version (not a downgrade channel)', false)
  .option(
    '--repo <owner/repo>',
    `[testing/emergency] GitHub repo to query (default ${DEFAULT_REPO})`,
  )
  .option('--target <target>', '[testing/emergency] override the release target (e.g. macos-arm64)')
  .action(async (opts: { check: boolean; force: boolean; repo?: string; target?: string }) => {
    process.exit(
      await runUpgrade({
        check: opts.check,
        force: opts.force,
        repo: opts.repo,
        target: opts.target,
      }),
    )
  })

program
  .command('restart')
  .description(
    'Restart the c3 OS service or --daemon background process so an upgraded binary takes effect (does not upgrade or download)',
  )
  .action(async () => {
    process.exit(await runRestart())
  })

program
  .command('audit-codex-sandbox')
  .description(
    'List sessions/automations that carry Codex danger-full-access without an explicit authorization record (2026-09-28)',
  )
  .option('--db <path>', 'path to the c3 database (default ~/.c3/c3.db)')
  .action((opts: { db?: string }) => {
    if (opts.db) setDbPath(resolve(opts.db))
    const db = getDb()
    if (!db) {
      console.error('[c3] error: c3.db unavailable — cannot run the audit')
      process.exit(1)
    }
    console.log(formatCodexSandboxAudit(auditCodexSandboxPromotions(db)))
    process.exit(0)
  })

// Hidden: never invoked by a user. The console's "restart to update" spawns this
// so a managed instance (a --daemon process, a Windows scheduled task) can be
// replaced by something that outlives its exit.
program
  .command(UPDATE_ASSISTANT_COMMAND, { hidden: true })
  .description('[internal] finish a staged update after the running c3 exits')
  .requiredOption('--wait-pid <pid>', 'pid of the exiting c3 process')
  .requiredOption('--update-dir <path>', 'staging directory holding the verified package')
  .requiredOption('--form <form>', 'which form to relaunch: daemon | schtasks')
  .action(async (opts: { waitPid: string; updateDir: string; form: string }) => {
    const waitPid = Number(opts.waitPid)
    if (!Number.isInteger(waitPid) || waitPid <= 0) {
      console.error(`[c3] error: invalid --wait-pid: ${opts.waitPid}`)
      process.exit(1)
    }
    if (opts.form !== 'daemon' && opts.form !== 'schtasks') {
      console.error(`[c3] error: invalid --form: ${opts.form}`)
      process.exit(1)
    }
    process.exit(
      await runUpdateAssistant({ waitPid, updateDir: resolve(opts.updateDir), form: opts.form }),
    )
  })

program.parseAsync(process.argv).catch((err) => {
  console.error('[c3] fatal:', err)
  process.exit(1)
})
