import { describe, expect, it } from 'vitest'
import {
  INTENT_DETAIL_MIN_WIDTH,
  INTENT_LIST_SPLITTER_WIDTH,
  INTENT_LIST_WIDTH_DESKTOP,
  clampIntentListWidth,
  maxIntentListWidth,
  resolveIntentListCollapsedWidth,
  resolveIntentListDefaultWidth,
} from './intent-list-resize'

describe('resolveIntentListDefaultWidth', () => {
  it('returns 960 on wide desktop', () => {
    expect(resolveIntentListDefaultWidth(1920)).toBe(960)
    expect(resolveIntentListDefaultWidth(1025)).toBe(960)
  })

  it('narrows with 68vw below 1024 with a 450px floor', () => {
    expect(resolveIntentListDefaultWidth(1024)).toBe(
      Math.max(450, Math.min(960, Math.round(1024 * 0.68))),
    )
    expect(resolveIntentListDefaultWidth(800)).toBe(
      Math.max(450, Math.min(960, Math.round(800 * 0.68))),
    )
    expect(resolveIntentListDefaultWidth(600)).toBe(450)
  })
})

describe('resolveIntentListCollapsedWidth', () => {
  it('returns 480 on wide desktop', () => {
    expect(resolveIntentListCollapsedWidth(1280)).toBe(480)
  })

  it('narrows with 34vw below 1024 with a 280px floor', () => {
    expect(resolveIntentListCollapsedWidth(800)).toBe(
      Math.max(280, Math.min(480, Math.round(800 * 0.34))),
    )
    expect(resolveIntentListCollapsedWidth(700)).toBe(280)
  })
})

describe('clampIntentListWidth', () => {
  const W = INTENT_LIST_WIDTH_DESKTOP
  const wideContainer = 2400

  it('clamps to [W, 2W] when detail has room', () => {
    expect(clampIntentListWidth(500, { defaultW: W, containerWidth: wideContainer })).toBe(W)
    expect(clampIntentListWidth(1200, { defaultW: W, containerWidth: wideContainer })).toBe(1200)
    expect(clampIntentListWidth(3000, { defaultW: W, containerWidth: wideContainer })).toBe(2 * W)
  })

  it('stops below 2W when detail min would be violated', () => {
    const container = W * 2 + INTENT_LIST_SPLITTER_WIDTH + INTENT_DETAIL_MIN_WIDTH - 50
    const max = maxIntentListWidth({ defaultW: W, containerWidth: container })
    expect(max).toBeLessThan(2 * W)
    expect(clampIntentListWidth(2 * W, { defaultW: W, containerWidth: container })).toBe(max)
  })

  it('allows intermediate widths between W and max', () => {
    const px = clampIntentListWidth(1100, { defaultW: W, containerWidth: wideContainer })
    expect(px).toBe(1100)
    expect(clampIntentListWidth(900, { defaultW: W, containerWidth: wideContainer })).toBe(W)
  })
})
