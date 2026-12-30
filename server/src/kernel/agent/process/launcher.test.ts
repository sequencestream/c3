import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VendorId } from '../adapters/types.js'
import { DSH_SUPPORTED_PACKAGE_VERSION as dshVersion } from '../adapters/dsh/capabilities.js'
import {
  HOST_BINARIES,
  vendorCompatibilityLabel,
  applyVendorCliChoices,
  cleanManagedHistory,
  lookupCommand,
  managedBinPath,
  managedVendorSpecs,
  parseVendorVersion,
  probeAll,
  readVendorCliStatus,
  refreshManagedVendorClisInBackground,
  resetProbeCache,
  resolveExecutable,
  satisfiesRange,
  selectNpmVersion,
  shouldCheckRemote,
  syncManagedVendorCli,
  vendorManifestPath,
} from './launcher.js'
import { getVendorCliVersions, saveSettings, setSettingsPath } from '../../config/index.js'
import { releaseConfigDb, useConfigDb } from '../../config/config-fixture.js'
import { writeAtomic } from '../../config/store.js'

let dir = ''
const savedPath = process.env.PATH

function fakeBin(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\necho "${text}"\n`, 'utf-8')
  chmodSync(path, 0o755)
}

function writeManifest(data: unknown): void {
  const path = vendorManifestPath(dir)
  mkdirSync(dirname(path), { recursive: true })
  writeAtomic(path, data)
}

/** A manifest already carrying a pinned-version fallback, for the cases that must drop it. */
function writeStaleDegradationManifest(): void {
  writeManifest({
    version: 1,
    vendors: {
      claude: {
        vendor: 'claude',
        source: 'managed',
        selectedVersion: '1.3.0',
        latestCompatibleVersion: '1.3.0',
        compatibleRange: vendorCompatibilityLabel('claude'),
        degradation: {
          reason: 'pinned-version-unavailable',
          pinnedVersion: '1.0.0',
          resolvedVersion: '1.3.0',
        },
        versionHistory: [{ version: '1.3.0', status: 'installed' }],
      },
    },
  })
}

beforeEach(() => {
  dir = join(tmpdir(), `c3-launcher-${process.pid}-${Date.now()}-${Math.random()}`)
  mkdirSync(dir, { recursive: true })
  setSettingsPath(join(dir, 'settings.json'))
  useConfigDb(dir)
  resetProbeCache()
  delete process.env.CLAUDE_PATH
  delete process.env.CODEX_PATH
  delete process.env.CURSOR_PATH
  delete process.env.DSH_PATH
})

afterEach(() => {
  releaseConfigDb()
  process.env.PATH = savedPath
  delete process.env.CLAUDE_PATH
  delete process.env.CODEX_PATH
  delete process.env.CURSOR_PATH
  delete process.env.DSH_PATH
  resetProbeCache()
  rmSync(dir, { recursive: true, force: true })
})

describe('lookupCommand', () => {
  it('uses `where <binary>` on Windows (no `sh` there)', () => {
    expect(lookupCommand('codex', 'win32')).toEqual(['where', ['codex']])
  })

  it('uses portable `sh -c command -v <binary>` on POSIX', () => {
    expect(lookupCommand('claude', 'darwin')).toEqual(['sh', ['-c', 'command -v claude']])
  })
})

describe('vendor executable resolution', () => {
  it('honors a valid env override before managed CLI', () => {
    const override = join(dir, 'custom', 'claude')
    fakeBin(override, 'claude 1.2.3')
    fakeBin(managedBinPath('claude', '2.0.0', dir), 'claude 2.0.0')
    process.env.CLAUDE_PATH = override

    const result = resolveExecutable('claude')

    expect(result.source).toBe('env-override')
    expect(result.path).toBe(override)
    expect(result.version).toBe('1.2.3')
  })

  it('does not silently fall back when an env override is invalid', () => {
    process.env.CODEX_PATH = join(dir, 'missing-codex')
    fakeBin(managedBinPath('codex', '2.0.0', dir), 'codex 2.0.0')

    const result = resolveExecutable('codex')

    expect(result.source).toBe('override-invalid')
    expect(result.path).toBeNull()
    expect(result.error).toContain('CODEX_PATH invalid')
  })

  it('uses an installed managed CLI in a service-like empty PATH environment', () => {
    const path = managedBinPath('codex', '0.142.3', dir)
    fakeBin(path, 'codex 0.142.3')
    writeManifest({
      version: 1,
      vendors: {
        codex: {
          vendor: 'codex',
          source: 'managed',
          selectedVersion: '0.142.3',
          compatibleRange: vendorCompatibilityLabel('codex'),
          path,
          versionHistory: [],
        },
      },
    })
    process.env.PATH = ''

    const result = resolveExecutable('codex')

    expect(result.source).toBe('managed')
    expect(result.path).toBe(path)
  })

  it('falls back to host PATH only after managed is unusable', () => {
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '9.9.9',
          compatibleRange: vendorCompatibilityLabel('claude'),
          path: managedBinPath('claude', '9.9.9', dir),
          versionHistory: [],
        },
      },
    })
    const hostDir = join(dir, 'host')
    fakeBin(join(hostDir, 'claude'), 'claude 1.0.0')
    process.env.PATH = `${hostDir}:/bin`

    const result = resolveExecutable('claude')

    expect(result.source).toBe('host-path-fallback')
    expect(result.managedError).toContain('managed claude 9.9.9 unusable')
  })

  it('accepts a host dsh that prints a bare pre-release version', () => {
    const hostDir = join(dir, 'host')
    fakeBin(join(hostDir, 'dsh'), '0.2.2-rc.1')
    process.env.PATH = `${hostDir}:/bin`

    const result = resolveExecutable('dsh')

    expect(result.source).toBe('host-path-fallback')
    expect(result.version).toBe('0.2.2-rc.1')
    expect(result.path).toBe(join(hostDir, 'dsh'))
  })
})

describe('npm package selection', () => {
  const packument = {
    'dist-tags': { stable: '1.2.0', latest: '1.3.0', 'darwin-arm64': '0.142.3' },
    versions: {
      '1.1.0': { version: '1.1.0', dist: { tarball: 't', integrity: 'i' } },
      '1.2.0': { version: '1.2.0', dist: { tarball: 't', integrity: 'i' } },
      '1.3.0': { version: '1.3.0', dist: { tarball: 't', integrity: 'i' } },
      '0.142.3': { version: '0.142.3', dist: { tarball: 't', integrity: 'i' } },
    },
  }

  it('selects Claude latest before stable when compatible', () => {
    expect(selectNpmVersion('claude', packument)).toEqual({ version: '1.3.0', sourceTag: 'latest' })
  })

  it('selects Codex platform dist-tag before latest', () => {
    expect(selectNpmVersion('codex', packument, 'darwin', 'arm64')).toEqual({
      version: '0.142.3',
      sourceTag: 'darwin-arm64',
    })
  })

  it('keeps the managed dsh pin and install hint aligned with both installed SDK packages', () => {
    const load = createRequire(import.meta.url)
    expect(load('@deepseek-ai/dsh-sdk-client/package.json').version).toBe(dshVersion)
    expect(load('@deepseek-ai/dsh-sdk-protocol/package.json').version).toBe(dshVersion)
    expect(vendorCompatibilityLabel('dsh')).toBe(dshVersion)
    expect(HOST_BINARIES.dsh?.installHint).toContain(`@deepseek-ai/dsh@${dshVersion}`)
  })

  it('selects the exact dsh pre-release even when latest is a newer stable version', () => {
    expect(
      selectNpmVersion('dsh', {
        'dist-tags': { latest: '0.3.0' },
        versions: {
          [dshVersion]: { version: dshVersion, dist: { tarball: 't', integrity: 'i' } },
          '0.3.0': { version: '0.3.0', dist: { tarball: 't', integrity: 'i' } },
        },
      }),
    ).toEqual({ version: dshVersion, sourceTag: 'exact' })
  })

  it('rejects a dsh packument that does not publish the pinned pre-release', () => {
    expect(() =>
      selectNpmVersion('dsh', {
        'dist-tags': { latest: '0.3.0' },
        versions: {
          '0.3.0': { version: '0.3.0', dist: { tarball: 't', integrity: 'i' } },
        },
      }),
    ).toThrow(`no dsh npm version satisfies ${dshVersion}`)
  })

  it('keeps Claude on the newest stable release when latest is a pre-release', () => {
    expect(
      selectNpmVersion('claude', {
        'dist-tags': { latest: '1.4.0-rc.1' },
        versions: {
          '1.2.0': { version: '1.2.0', dist: { tarball: 't', integrity: 'i' } },
          '1.4.0-rc.1': { version: '1.4.0-rc.1', dist: { tarball: 't', integrity: 'i' } },
        },
      }),
    ).toEqual({ version: '1.2.0', sourceTag: 'compatible-highest' })
  })
})

describe('version parsing and range checks', () => {
  it('parses vendor-specific version output', () => {
    expect(parseVendorVersion('claude', 'Claude Code 1.2.3')).toBe('1.2.3')
    expect(parseVendorVersion('claude', '2.1.195 (Claude Code)')).toBe('2.1.195')
    expect(parseVendorVersion('claude', '0.4.7 (claude code)')).toBe('0.4.7')
    expect(parseVendorVersion('claude', 'claude 3.0.0')).toBe('3.0.0')
    expect(parseVendorVersion('codex', 'codex 0.142.3')).toBe('0.142.3')
    expect(parseVendorVersion('codex', 'codex-cli 0.142.4')).toBe('0.142.4')
    expect(parseVendorVersion('codex', 'random 0.142.3')).toBeNull()
    expect(parseVendorVersion('dsh', '0.2.2-rc.1')).toBe('0.2.2-rc.1')
    expect(parseVendorVersion('dsh', 'dsh 0.2.2-rc.1')).toBe('0.2.2-rc.1')
    expect(parseVendorVersion('dsh', 'v0.2.2-rc.1')).toBe('0.2.2-rc.1')
  })

  it('checks simple compatible ranges', () => {
    expect(satisfiesRange('1.2.3', '>=1.0.0 <2.0.0')).toBe(true)
    expect(satisfiesRange('2.0.0', '>=1.0.0 <2.0.0')).toBe(false)
  })
})

describe('syncManagedVendorCli failure recovery', () => {
  it('installs a verified npm package into the managed vendor directory', async () => {
    const tarball = Buffer.from('fake tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { stable: '1.2.3' },
      versions: {
        '1.2.3': {
          version: '1.2.3',
          dist: { tarball: 'https://registry.example/claude.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })

    const result = await syncManagedVendorCli('claude', {
      fetch: fetchMock as unknown as typeof fetch,
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"claude":"cli/claude"}}', 'utf-8')
        fakeBin(join(pkg, 'cli', 'claude'), 'claude 1.2.3')
      },
    })

    expect(result.source).toBe('managed')
    expect(result.path).toBe(managedBinPath('claude', '1.2.3', dir))
    expect(result.version).toBe('1.2.3')
  })

  it('keeps the event loop responsive while npm installation is in flight', async () => {
    const tarball = Buffer.from('async install tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { latest: '1.2.5' },
      versions: {
        '1.2.5': {
          version: '1.2.5',
          dist: { tarball: 'https://registry.example/claude.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })
    let finishInstall!: () => void
    const installPending = new Promise<void>((resolve) => {
      finishInstall = resolve
    })
    const installPackage = vi.fn(() => installPending)

    const sync = syncManagedVendorCli('claude', {
      fetch: fetchMock as unknown as typeof fetch,
      installPackage,
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"claude":"cli/claude"}}', 'utf-8')
        fakeBin(join(pkg, 'cli', 'claude'), 'claude 1.2.5')
      },
    })

    await vi.waitFor(() => expect(installPackage).toHaveBeenCalledOnce())
    expect(installPackage).toHaveBeenCalledWith(expect.any(String), process.platform, {
      omitPeerDependencies: true,
    })
    let timerFired = false
    setTimeout(() => (timerFired = true), 0)
    await vi.waitFor(() => expect(timerFired).toBe(true))

    finishInstall()
    await expect(sync).resolves.toMatchObject({ source: 'managed', version: '1.2.5' })
  })

  it('installs dsh peer dependencies that the boot package imports', async () => {
    writeManifest({
      version: 1,
      vendors: {
        dsh: {
          vendor: 'dsh',
          source: 'managed',
          compatibleRange: '0.2.2-rc.1',
          versionHistory: [],
        },
      },
    })
    const tarball = Buffer.from('dsh tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { latest: dshVersion },
      versions: {
        [dshVersion]: {
          version: dshVersion,
          dist: { tarball: 'https://registry.example/dsh.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })
    const installPackage = vi.fn(async () => {})

    const result = await syncManagedVendorCli('dsh', {
      fetch: fetchMock as unknown as typeof fetch,
      installPackage,
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"dsh":"lib/bin.js"}}', 'utf-8')
        fakeBin(join(pkg, 'lib', 'bin.js'), dshVersion)
      },
    })

    expect(installPackage).toHaveBeenCalledWith(expect.any(String), process.platform, {
      omitPeerDependencies: false,
    })
    expect(result.source).toBe('managed')
    expect(result.version).toBe(dshVersion)
    const state = JSON.parse(readFileSync(vendorManifestPath(dir), 'utf8'))
    expect(state.vendors.dsh.compatibleRange).toBe(dshVersion)
  })

  it('stages a native executable and its sibling files on Windows', async () => {
    const tarball = Buffer.from('fake Windows tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { latest: '1.2.4' },
      versions: {
        '1.2.4': {
          version: '1.2.4',
          dist: { tarball: 'https://registry.example/claude.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })

    const result = await syncManagedVendorCli('claude', {
      platform: 'win32',
      arch: 'x64',
      fetch: fetchMock as unknown as typeof fetch,
      runVersion: () => 'claude 1.2.4',
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(join(pkg, 'cli'), { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"claude":"cli/claude.js"}}', 'utf-8')
        writeFileSync(join(pkg, 'cli', 'claude.js'), '#!/usr/bin/env node\n', 'utf-8')
        const native = join(pkg, 'vendor', 'claude-win32-x64')
        mkdirSync(native, { recursive: true })
        writeFileSync(join(native, 'claude.exe'), 'native executable', 'utf-8')
        writeFileSync(join(native, 'runtime.dll'), 'sibling dependency', 'utf-8')
        const helpers = join(pkg, 'vendor', 'path')
        mkdirSync(helpers, { recursive: true })
        writeFileSync(join(helpers, 'rg.exe'), 'helper executable', 'utf-8')
      },
    })

    const expected = managedBinPath('claude', '1.2.4', dir, 'win32')
    expect(result.path).toBe(expected)
    expect(readFileSync(expected, 'utf-8')).toBe('native executable')
    expect(readFileSync(join(dirname(expected), 'runtime.dll'), 'utf-8')).toBe('sibling dependency')
    expect(readFileSync(join(dirname(expected), 'rg.exe'), 'utf-8')).toBe('helper executable')
  })

  it('retries transient Windows directory rename failures when publishing', async () => {
    const tarball = Buffer.from('Windows locked directory tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { latest: '1.2.6' },
      versions: {
        '1.2.6': {
          version: '1.2.6',
          dist: { tarball: 'https://registry.example/claude.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })
    const rename = vi.fn((from: string, to: string) => {
      if (rename.mock.calls.length < 3) {
        throw Object.assign(new Error('directory is temporarily locked'), { code: 'EPERM' })
      }
      renameSync(from, to)
    })
    const wait = vi.fn(async () => {})

    const result = await syncManagedVendorCli('claude', {
      platform: 'win32',
      arch: 'x64',
      fetch: fetchMock as unknown as typeof fetch,
      rename,
      wait,
      runVersion: () => 'claude 1.2.6',
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(join(pkg, 'cli'), { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"claude":"cli/claude.js"}}', 'utf-8')
        writeFileSync(join(pkg, 'cli', 'claude.js'), '#!/usr/bin/env node\n', 'utf-8')
        const native = join(pkg, 'vendor', 'claude-win32-x64')
        mkdirSync(native, { recursive: true })
        writeFileSync(join(native, 'claude.exe'), 'native executable', 'utf-8')
      },
    })

    expect(result).toMatchObject({ source: 'managed', version: '1.2.6' })
    expect(rename).toHaveBeenCalledTimes(3)
    expect(wait).toHaveBeenNthCalledWith(1, 100)
    expect(wait).toHaveBeenNthCalledWith(2, 200)
  })

  it('does not retry a non-transient Windows directory rename failure', async () => {
    const tarball = Buffer.from('Windows invalid rename tarball')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const packument = {
      'dist-tags': { latest: '1.2.7' },
      versions: {
        '1.2.7': {
          version: '1.2.7',
          dist: { tarball: 'https://registry.example/claude.tgz', integrity },
        },
      },
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => packument })
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () =>
          tarball.buffer.slice(tarball.byteOffset, tarball.byteOffset + tarball.byteLength),
      })
    const rename = vi.fn(() => {
      throw Object.assign(new Error('invalid source'), { code: 'ENOENT' })
    })
    const wait = vi.fn(async () => {})

    const result = await syncManagedVendorCli('claude', {
      platform: 'win32',
      arch: 'x64',
      fetch: fetchMock as unknown as typeof fetch,
      rename,
      wait,
      runVersion: () => 'claude 1.2.7',
      unpack: (_archive, dest) => {
        const pkg = join(dest, 'package')
        mkdirSync(join(pkg, 'cli'), { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{"bin":{"claude":"cli/claude.js"}}', 'utf-8')
        writeFileSync(join(pkg, 'cli', 'claude.js'), '#!/usr/bin/env node\n', 'utf-8')
        const native = join(pkg, 'vendor', 'claude-win32-x64')
        mkdirSync(native, { recursive: true })
        writeFileSync(join(native, 'claude.exe'), 'native executable', 'utf-8')
      },
    })

    expect(result.managedError).toContain('invalid source')
    expect(rename).toHaveBeenCalledOnce()
    expect(wait).not.toHaveBeenCalled()
  })

  it('keeps an old selected managed version when the remote sync fails', async () => {
    const old = managedBinPath('claude', '1.0.0', dir)
    fakeBin(old, 'claude 1.0.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          path: old,
          versionHistory: [],
        },
      },
    })
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503 }) as Response)

    const result = await syncManagedVendorCli('claude', { fetch: fetchMock })

    expect(result.source).toBe('managed')
    expect(result.path).toBe(old)
    expect(result.managedError).toContain('packument fetch failed')
  })
})

describe('refreshManagedVendorClisInBackground', () => {
  function manifestEntry(vendor: VendorId): Record<string, unknown> {
    try {
      const state = JSON.parse(readFileSync(vendorManifestPath(dir), 'utf-8')) as {
        vendors: Partial<Record<VendorId, Record<string, unknown>>>
      }
      return state.vendors[vendor] ?? {}
    } catch {
      return {}
    }
  }

  function writeLastCheck(at: string): void {
    const entry = (vendor: VendorId) => ({
      vendor,
      source: 'managed',
      lastRemoteCheckAt: at,
      compatibleRange: vendorCompatibilityLabel(vendor),
      versionHistory: [],
    })
    writeManifest({
      version: 1,
      vendors: {
        claude: entry('claude'),
        codex: entry('codex'),
        dsh: entry('dsh'),
      },
    })
  }

  it('returns while the remote check is still pending, so startup never waits', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let settled = false
    const fetchMock = vi.fn(async () => {
      await pending
      settled = true
      return { ok: false, status: 503 } as Response
    })

    refreshManagedVendorClisInBackground({ fetch: fetchMock as unknown as typeof fetch })

    // The trigger already returned with the registry request unresolved, so the
    // rest of the startup sequence (here: the health-log probe) proceeds now.
    expect(fetchMock).toHaveBeenCalled()
    expect(settled).toBe(false)
    expect(resolveExecutable('claude').source).toBeTruthy()

    release()
    await vi.waitFor(() => {
      expect(manifestEntry('claude').lastError).toContain('packument fetch failed')
    })
  })

  it('skips a vendor inside the 24h remote-check cooldown', () => {
    const now = new Date('2026-07-30T12:00:00.000Z')
    writeLastCheck('2026-07-30T00:00:00.000Z')
    const fetchMock = vi.fn()

    refreshManagedVendorClisInBackground({
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    })

    expect(shouldCheckRemote('claude', now.getTime())).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('checks again once the cooldown expired, and swallows the failure', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const now = new Date('2026-07-30T12:00:00.000Z')
    writeLastCheck('2026-07-29T10:00:00.000Z')
    // An empty packument makes the version selection throw, i.e. the sync promise
    // REJECTS instead of degrading internally — the path the background catch owns.
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }) as Response)

    refreshManagedVendorClisInBackground({
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    })

    expect(fetchMock).toHaveBeenCalledTimes(managedVendorSpecs().length)
    await vi.waitFor(() => {
      expect(manifestEntry('claude').source).toBe('install-failed')
    })
    expect(manifestEntry('claude').lastError).toContain('no claude npm version satisfies')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(unhandled).toEqual([])
    process.off('unhandledRejection', onUnhandled)
  })
})

describe('probeAll', () => {
  it('covers every host-CLI vendor and carries each source', () => {
    const probes = probeAll()
    // Only vendors c3 launches as a host process are probed: a vendor whose
    // runtime is an in-process SDK has no binary to find, and reporting one as
    // "missing" would put an install hint in front of the user for a CLI c3 never
    // runs. Every vendor qualifies today, npm-distributed or not.
    expect(probes.map((p) => p.vendor).sort()).toEqual(Object.keys(HOST_BINARIES).sort())
    expect(probes.map((p) => p.vendor)).toContain('cursor')
    for (const p of probes) expect(p.source).toBeTruthy()
  })
})

describe('unmanaged host CLI resolution', () => {
  it('resolves an unmanaged vendor from its env override, reporting the raw version', () => {
    const bin = join(dir, 'bin', 'cursor-agent')
    fakeBin(bin, '2026.08.04-aaa8809')
    process.env.CURSOR_PATH = bin
    const probe = resolveExecutable('cursor')
    expect(probe.source).toBe('env-override')
    expect(probe.path).toBe(bin)
    expect(probe.version).toBe('2026.08.04-aaa8809')
    // Nothing distributes it, so there is no range to report a version against.
    expect(probe.compatibleRange).toBe('')
  })

  it('falls straight to host PATH without probing a managed install', () => {
    const binDir = join(dir, 'hostbin')
    fakeBin(join(binDir, 'cursor-agent'), '2026.08.04-aaa8809')
    process.env.PATH = `${binDir}:/bin`
    // A pin and a manifest entry would both steer a managed vendor; an unmanaged
    // one must ignore them, because `~/.c3/vendor/cursor/...` is never populated.
    pinVendorCliVersion('cursor', '2026.01.01-deadbee')
    writeManifest({
      version: 1,
      vendors: { cursor: { vendor: 'cursor', source: 'managed', selectedVersion: '2026.01.01' } },
    })
    resetProbeCache()
    const probe = resolveExecutable('cursor')
    expect(probe.source).toBe('host-path-fallback')
    expect(probe.version).toBe('2026.08.04-aaa8809')
  })

  it('reports a missing unmanaged CLI as missing, never as a failed install', () => {
    process.env.PATH = `${join(dir, 'empty')}:/bin`
    const probe = resolveExecutable('cursor')
    // `install-failed` would blame an install c3 never attempts for this vendor.
    expect(probe.source).toBe('missing')
    expect(probe.path).toBeNull()
    expect(probe.managedError).toBeUndefined()
    expect(probe.installHint).toContain('CURSOR_PATH')
  })

  it('keeps an unmanaged vendor out of the npm distribution set', () => {
    expect(managedVendorSpecs().map((s) => s.vendor)).toEqual(['claude', 'codex', 'dsh'])
    // Reaching the npm version selector for it is a wiring bug, not a soft miss.
    expect(() => selectNpmVersion('cursor', { 'dist-tags': {}, versions: {} })).toThrow(
      /not distributed by c3/,
    )
  })

  it('parses the date-and-sha version cursor-agent prints, and only that shape', () => {
    expect(parseVendorVersion('cursor', '2026.08.04-aaa8809')).toBe('2026.08.04-aaa8809')
    // Older builds carry more segments.
    expect(parseVendorVersion('cursor', '2026.06.15-18-00-12-6f5a2cf')).toBe(
      '2026.06.15-18-00-12-6f5a2cf',
    )
    expect(parseVendorVersion('cursor', 'garbage')).toBeNull()
  })
})

// Write a vendorCliVersions pin through the real saveSettings path so the
// settings cache (which getVendorCliVersions reads) reflects the choice — the
// same path the save_settings handler takes. Direct file writes would bypass
// the in-memory cache and leave getVendorCliVersions reading stale data.
function pinVendorCliVersion(vendor: VendorId, version: string | undefined): void {
  const existing = getVendorCliVersions()
  const next = { ...existing }
  if (version) next[vendor] = version
  else delete next[vendor]
  saveSettings({
    agents: [
      {
        id: 'system',
        vendor: 'claude',
        configMode: 'system',
        displayName: 'System',
        config: { baseUrl: '', apiKey: '', model: '' },
      },
    ],
    defaultAgentId: 'system',
    toolAgentId: '',
    intentAgentId: '',
    specAgentId: '',
    specReviewAgentId: '',
    automationAgentId: '',
    reviewAgentId: '',
    fixAgentId: '',
    workAgentId: '',
    vendorCliVersions: next,
  })
}

describe('resolveExecutable effective-version priority chain', () => {
  it('prefers the vendorCliVersions choice when installed and compatible', () => {
    fakeBin(managedBinPath('claude', '1.0.0', dir), 'claude 1.0.0')
    fakeBin(managedBinPath('claude', '1.3.0', dir), 'claude 1.3.0')
    pinVendorCliVersion('claude', '1.0.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          path: managedBinPath('claude', '1.0.0', dir),
          versionHistory: [
            {
              version: '1.0.0',
              status: 'installed',
              installedPath: managedBinPath('claude', '1.0.0', dir),
            },
            {
              version: '1.3.0',
              status: 'installed',
              installedPath: managedBinPath('claude', '1.3.0', dir),
            },
          ],
        },
      },
    })

    const result = resolveExecutable('claude')

    expect(result.source).toBe('managed')
    expect(result.expectedVersion).toBe('1.0.0')
    expect(result.path).toBe(managedBinPath('claude', '1.0.0', dir))
  })

  it('degrades to latestCompatibleVersion when the pin is missing and records it structurally', () => {
    // Choice 1.0.0 dir does NOT exist (uninstalled); latest 1.3.0 is installed.
    fakeBin(managedBinPath('claude', '1.3.0', dir), 'claude 1.3.0')
    pinVendorCliVersion('claude', '1.0.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [{ version: '1.3.0', status: 'installed' }],
        },
      },
    })

    const result = resolveExecutable('claude')

    expect(result.source).toBe('managed')
    expect(result.expectedVersion).toBe('1.3.0')
    const status = readVendorCliStatus('claude')
    // The fallback is stated as structured data, not as an English sentence: the
    // pin and the version actually running are named separately, and
    // `resolvedVersion` agrees with the `activeVersion` the panel shows.
    expect(status.degradation).toEqual({
      reason: 'pinned-version-unavailable',
      pinnedVersion: '1.0.0',
      resolvedVersion: '1.3.0',
    })
    expect(status.activeVersion).toBe('1.3.0')
    // No server-built wording survives — least of all one calling the pin "active".
    expect(status.lastError).toBeUndefined()
    // The user's vendorCliVersions choice must NOT be rewritten.
    expect(getVendorCliVersions().claude).toBe('1.0.0')
  })

  it('auto-follows latestCompatibleVersion when no choice is set', () => {
    fakeBin(managedBinPath('claude', '1.3.0', dir), 'claude 1.3.0')
    pinVendorCliVersion('claude', undefined)
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [{ version: '1.3.0', status: 'installed' }],
        },
      },
    })

    const result = resolveExecutable('claude')

    expect(result.source).toBe('managed')
    expect(result.expectedVersion).toBe('1.3.0')
    // Auto-follow is not a degradation: nothing was pinned, so nothing fell back.
    expect(readVendorCliStatus('claude').degradation).toBeUndefined()
  })

  it('clears a stale degradation once the pinned version resolves again', () => {
    fakeBin(managedBinPath('claude', '1.0.0', dir), 'claude 1.0.0')
    pinVendorCliVersion('claude', '1.0.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.3.0',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          degradation: {
            reason: 'pinned-version-unavailable',
            pinnedVersion: '1.0.0',
            resolvedVersion: '1.3.0',
          },
          versionHistory: [{ version: '1.0.0', status: 'installed' }],
        },
      },
    })

    resolveExecutable('claude')

    const status = readVendorCliStatus('claude')
    expect(status.activeVersion).toBe('1.0.0')
    expect(status.degradation).toBeUndefined()
  })

  it('clears a stale degradation when an env override takes over resolution', () => {
    // The pin is not in play at all once an override wins, so a leftover fallback
    // record would name a version c3 is no longer running.
    const override = join(dir, 'custom', 'claude')
    fakeBin(override, 'claude 1.2.3')
    process.env.CLAUDE_PATH = override
    writeStaleDegradationManifest()

    expect(resolveExecutable('claude').source).toBe('env-override')
    expect(readVendorCliStatus('claude').degradation).toBeUndefined()
  })

  it('clears a stale degradation when an invalid env override leaves nothing resolved', () => {
    // Worst case: the manifest would keep claiming a healthy fallback while nothing
    // runs, and the panel would render that claim instead of this error.
    process.env.CLAUDE_PATH = join(dir, 'missing', 'claude')
    writeStaleDegradationManifest()

    expect(resolveExecutable('claude').source).toBe('override-invalid')
    const status = readVendorCliStatus('claude')
    expect(status.degradation).toBeUndefined()
    expect(status.lastError).toContain('invalid')
  })
})

describe('syncManagedVendorCli download-target decoupling', () => {
  it('downloads the latest compatible version even when vendorCliVersions pins a history version', async () => {
    // Pin an installed history version as the effective choice.
    fakeBin(managedBinPath('claude', '1.0.0', dir), 'claude 1.0.0')
    pinVendorCliVersion('claude', '1.0.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          path: managedBinPath('claude', '1.0.0', dir),
          versionHistory: [{ version: '1.0.0', status: 'installed' }],
        },
      },
    })
    // The latest 1.3.0 already downloaded (so sync takes the already-present path).
    fakeBin(managedBinPath('claude', '1.3.0', dir), 'claude 1.3.0')
    const packument = {
      'dist-tags': { latest: '1.3.0' },
      versions: {
        '1.0.0': { version: '1.0.0', dist: { tarball: 't', integrity: 'i' } },
        '1.3.0': { version: '1.3.0', dist: { tarball: 't', integrity: 'i' } },
      },
    }
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => packument }) as Response)

    await syncManagedVendorCli('claude', { fetch: fetchMock as unknown as typeof fetch })

    const status = readVendorCliStatus('claude')
    // Download target tracked the latest, NOT the pin.
    expect(status.downloadTargetVersion).toBe('1.3.0')
    // The user's effective choice is preserved (not overwritten to latest).
    expect(status.activeVersion).toBe('1.0.0')
    // The latest entered the installed history (selectable next time).
    expect(status.installedVersions.map((v) => v.version)).toContain('1.3.0')
  })
})

describe('applyVendorCliChoices (save_settings manifest sync)', () => {
  it('sets selectedVersion to an installed+compatible choice and clears lastError', () => {
    fakeBin(managedBinPath('claude', '1.2.0', dir), 'claude 1.2.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          latestCompatibleVersion: '1.3.0',
          lastError: 'prior error',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [{ version: '1.2.0', status: 'installed' }],
        },
      },
    })

    applyVendorCliChoices({ claude: '1.2.0' })

    const status = readVendorCliStatus('claude')
    expect(status.activeVersion).toBe('1.2.0')
    expect(status.lastError).toBeUndefined()
  })

  it('keeps an uninstalled choice and records lastError (does not clear)', () => {
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [],
        },
      },
    })

    applyVendorCliChoices({ claude: '9.9.9' })

    const status = readVendorCliStatus('claude')
    expect(status.activeVersion).toBe('9.9.9')
    expect(status.lastError).toContain('9.9.9')
    // Nothing has been resolved at this point, so no fallback may be claimed —
    // and the free text must not call the pin "active" either.
    expect(status.degradation).toBeUndefined()
    expect(status.lastError).not.toContain('active')
  })

  it('auto-follows latestCompatibleVersion when choice is empty', () => {
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [],
        },
      },
    })

    applyVendorCliChoices({})

    expect(readVendorCliStatus('claude').activeVersion).toBe('1.3.0')
  })

  it('refreshes the probe cache so the next resolve reflects the new choice', () => {
    fakeBin(managedBinPath('claude', '1.2.0', dir), 'claude 1.2.0')
    fakeBin(managedBinPath('claude', '1.3.0', dir), 'claude 1.3.0')
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          latestCompatibleVersion: '1.3.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: [
            { version: '1.2.0', status: 'installed' },
            { version: '1.3.0', status: 'installed' },
          ],
        },
      },
    })
    // Prime the cache with the auto choice (1.3.0).
    pinVendorCliVersion('claude', '1.3.0')
    expect(resolveExecutable('claude').expectedVersion).toBe('1.3.0')

    // Simulate the save_settings flow: write the new choice to settings, then
    // applyVendorCliChoices (which resets the probe cache). The next resolve
    // must reflect 1.2.0, not the cached 1.3.0.
    pinVendorCliVersion('claude', '1.2.0')
    applyVendorCliChoices({ claude: '1.2.0' })
    expect(resolveExecutable('claude').expectedVersion).toBe('1.2.0')
  })
})

describe('cleanManagedHistory protects the effective choice', () => {
  it('does not delete the selectedVersion directory even when over the history limit', () => {
    const sel = managedBinPath('claude', '1.0.0', dir)
    fakeBin(sel, 'claude 1.0.0')
    pinVendorCliVersion('claude', '1.0.0')
    // Build a history past the limit; the selected 1.0.0 sits beyond HISTORY_LIMIT.
    const history = []
    for (let i = 0; i < 25; i++) history.push({ version: `0.0.${i}`, status: 'installed' })
    history.push({ version: '1.0.0', status: 'installed', installedPath: sel })
    writeManifest({
      version: 1,
      vendors: {
        claude: {
          vendor: 'claude',
          source: 'managed',
          selectedVersion: '1.0.0',
          compatibleRange: vendorCompatibilityLabel('claude'),
          versionHistory: history,
        },
      },
    })

    cleanManagedHistory('claude')

    // The selected version dir survives.
    expect(existsSync(managedBinPath('claude', '1.0.0', dir))).toBe(true)
  })
})
