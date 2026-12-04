/**
 * Unit tests for per-workspace queue scheduling round interval normalization and accessor.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  QUEUE_SCHEDULER_INTERVAL_MINUTES_OPTIONS,
  DEFAULT_QUEUE_SCHEDULER_INTERVAL_MINUTES,
} from '@ccc/shared/protocol'
import type { WorkspaceSetting } from '@ccc/shared/protocol'
import {
  normalizeWorkspaceSetting,
  normalizeQueueSchedulerIntervalMinutes,
  getQueueSchedulerRoundMs,
  saveWorkspaceSetting,
  loadWorkspaceSetting,
} from './index.js'
import { releaseConfigDb, useConfigDb } from './config-fixture.js'

const WS_A = '/test/project-a'
const WS_B = '/test/project-b'

let tmpDir: string
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'c3-queue-scheduler-interval-'))
  useConfigDb(tmpDir)
})
afterEach(() => {
  releaseConfigDb()
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('queueSchedulerIntervalMinutes normalize', () => {
  it('defaults to 1 when absent or invalid', () => {
    expect(normalizeWorkspaceSetting({}).queueSchedulerIntervalMinutes).toBe(1)
    expect(normalizeWorkspaceSetting(null).queueSchedulerIntervalMinutes).toBe(1)
    expect(normalizeQueueSchedulerIntervalMinutes(undefined)).toBe(
      DEFAULT_QUEUE_SCHEDULER_INTERVAL_MINUTES,
    )
    expect(normalizeQueueSchedulerIntervalMinutes('x')).toBe(1)
    expect(normalizeQueueSchedulerIntervalMinutes(3)).toBe(1)
    expect(normalizeQueueSchedulerIntervalMinutes(NaN)).toBe(1)
  })

  it('accepts each fixed option', () => {
    for (const minutes of QUEUE_SCHEDULER_INTERVAL_MINUTES_OPTIONS) {
      expect(
        normalizeWorkspaceSetting({ queueSchedulerIntervalMinutes: minutes })
          .queueSchedulerIntervalMinutes,
      ).toBe(minutes)
      expect(normalizeQueueSchedulerIntervalMinutes(minutes)).toBe(minutes)
    }
  })

  it('floors fractional values then validates', () => {
    expect(normalizeQueueSchedulerIntervalMinutes(10.9)).toBe(10)
    expect(normalizeQueueSchedulerIntervalMinutes(2.1)).toBe(2)
    expect(normalizeQueueSchedulerIntervalMinutes(1.99)).toBe(1)
  })
})

describe('getQueueSchedulerRoundMs — workspace isolation', () => {
  it('reads distinct saved intervals per workspace', () => {
    saveWorkspaceSetting(WS_A, {
      queueSchedulerIntervalMinutes: 10,
    } as WorkspaceSetting)
    saveWorkspaceSetting(WS_B, {
      queueSchedulerIntervalMinutes: 1,
    } as WorkspaceSetting)
    expect(getQueueSchedulerRoundMs(WS_A)).toBe(600_000)
    expect(getQueueSchedulerRoundMs(WS_B)).toBe(60_000)
    expect(loadWorkspaceSetting(WS_A).queueSchedulerIntervalMinutes).toBe(10)
    expect(loadWorkspaceSetting(WS_B).queueSchedulerIntervalMinutes).toBe(1)
  })

  it('defaults to one minute when unset', () => {
    saveWorkspaceSetting(WS_A, {} as WorkspaceSetting)
    expect(getQueueSchedulerRoundMs(WS_A)).toBe(60_000)
  })
})
