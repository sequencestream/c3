import { describe, expect, it } from 'vitest'
import { normalizeWorkspaceSetting } from './index.js'

describe('queueAutoMergeEnabled normalize', () => {
  it('defaults off when absent or non-boolean', () => {
    expect(normalizeWorkspaceSetting({}).queueAutoMergeEnabled).toBeUndefined()
    expect(
      normalizeWorkspaceSetting({ queueAutoMergeEnabled: false }).queueAutoMergeEnabled,
    ).toBeUndefined()
    expect(
      normalizeWorkspaceSetting({ queueAutoMergeEnabled: 'true' }).queueAutoMergeEnabled,
    ).toBeUndefined()
  })

  it('persists only explicit true', () => {
    expect(normalizeWorkspaceSetting({ queueAutoMergeEnabled: true }).queueAutoMergeEnabled).toBe(
      true,
    )
  })
})
