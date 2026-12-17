import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  createInstallPromptSession,
  parseInstallPort,
  promptInstallSettings,
  type InstallPromptIO,
} from './service-install-prompt.js'

/** Fake interactive input with a fixed answer queue. */
function fakeIO(answers: Array<string | null>): {
  io: InstallPromptIO
  asked: string[]
  printed: string[]
} {
  const queue = [...answers]
  const asked: string[] = []
  const printed: string[] = []
  return {
    asked,
    printed,
    io: {
      ask: async (promptText) => {
        asked.push(promptText)
        return queue.length > 0 ? (queue.shift() ?? null) : null
      },
      print: (text) => {
        printed.push(text)
      },
    },
  }
}

const defaults = { defaultHost: '0.0.0.0', defaultPort: '3000' }

describe('parseInstallPort', () => {
  it('accepts valid TCP port numbers and rejects everything else', () => {
    expect(parseInstallPort('3000')).toBe(3000)
    expect(parseInstallPort('1')).toBe(1)
    expect(parseInstallPort('65535')).toBe(65535)
    expect(parseInstallPort('0')).toBeNull()
    expect(parseInstallPort('65536')).toBeNull()
    expect(parseInstallPort('abc')).toBeNull()
    expect(parseInstallPort('3000.5')).toBeNull()
    expect(parseInstallPort('')).toBeNull()
  })
})

describe('promptInstallSettings', () => {
  it('accepts the defaults with Enter and installs only on Y/y', async () => {
    const fake = fakeIO(['', '', 'Y'])
    const settings = await promptInstallSettings({ ...defaults, io: fake.io })
    expect(settings).toEqual({ host: '0.0.0.0', port: 3000 })
    expect(fake.asked).toEqual([
      'Host [0.0.0.0]: ',
      'Port [3000]: ',
      expect.stringContaining('Type Y'),
    ])
    expect(fake.printed.join('')).toContain('Host: 0.0.0.0')
    expect(fake.printed.join('')).toContain('Port: 3000')
  })

  it('lets the user modify Host and Port before confirming with lowercase y', async () => {
    const fake = fakeIO(['127.0.0.1', '4321', 'y'])
    const settings = await promptInstallSettings({ ...defaults, io: fake.io })
    expect(settings).toEqual({ host: '127.0.0.1', port: 4321 })
  })

  it('uses the supplied --host/--port values as the proposed defaults', async () => {
    const fake = fakeIO(['', '', 'y'])
    const settings = await promptInstallSettings({
      ...defaults,
      host: '192.168.1.20',
      port: '4000',
      io: fake.io,
    })
    expect(settings).toEqual({ host: '192.168.1.20', port: 4000 })
    expect(fake.asked[0]).toBe('Host [192.168.1.20]: ')
    expect(fake.asked[1]).toBe('Port [4000]: ')
  })

  it('does not install when the final answer is anything other than Y/y', async () => {
    for (const answer of ['', 'n', 'N', 'yes', 'yy', '1']) {
      const fake = fakeIO(['', '', answer])
      await expect(promptInstallSettings({ ...defaults, io: fake.io })).resolves.toBeNull()
    }
  })

  it('re-asks until the port is a valid TCP port', async () => {
    const fake = fakeIO(['', 'abc', '70000', '8080', 'y'])
    const settings = await promptInstallSettings({ ...defaults, io: fake.io })
    expect(settings).toEqual({ host: '0.0.0.0', port: 8080 })
    expect(fake.printed.join('')).toContain("Invalid port 'abc'")
    expect(fake.printed.join('')).toContain("Invalid port '70000'")
  })

  it('cancels when input reaches EOF at any step', async () => {
    await expect(promptInstallSettings({ ...defaults, io: fakeIO([null]).io })).resolves.toBeNull()
    await expect(
      promptInstallSettings({ ...defaults, io: fakeIO(['', null]).io }),
    ).resolves.toBeNull()
    await expect(
      promptInstallSettings({ ...defaults, io: fakeIO(['', '', null]).io }),
    ).resolves.toBeNull()
  })
})

describe('createInstallPromptSession', () => {
  it('keeps piped answers that arrive together for the next prompt', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    output.resume()
    const session = createInstallPromptSession(input, output)

    input.write('127.0.0.1\n4321\ny\n')
    input.end()

    const settings = await promptInstallSettings({
      ...defaults,
      io: session.io,
    })
    session.close()
    expect(settings).toEqual({ host: '127.0.0.1', port: 4321 })
  })
})
