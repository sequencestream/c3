/**
 * intent-list-resize.ts — desktop intent list column width (px) for drag resize.
 *
 * Mirrors global `.req-list` width rules: 960px on wide desktop, proportional
 * narrowing below 1024px viewport, with CSS min-width floors on that band.
 */

export const INTENT_LIST_WIDTH_DESKTOP = 960
export const INTENT_LIST_WIDTH_COLLAPSED = 480
export const INTENT_LIST_NARROW_BREAKPOINT = 1024
export const INTENT_LIST_NARROW_VW_RATIO = 0.68
export const INTENT_LIST_COLLAPSED_NARROW_VW_RATIO = 0.34
export const INTENT_LIST_NARROW_MIN_WIDTH = 450
export const INTENT_LIST_COLLAPSED_NARROW_MIN_WIDTH = 280
export const INTENT_LIST_SPLITTER_WIDTH = 6
/** Minimum detail column width when clamping list expand on narrow desktops. */
export const INTENT_DETAIL_MIN_WIDTH = 400

function narrowBandWidth(
  viewportWidthPx: number,
  fullPx: number,
  vwRatio: number,
  minPx: number,
): number {
  const scaled = Math.min(fullPx, Math.round(viewportWidthPx * vwRatio))
  return Math.max(minPx, scaled)
}

export function resolveIntentListDefaultWidth(viewportWidthPx: number): number {
  if (viewportWidthPx > INTENT_LIST_NARROW_BREAKPOINT) return INTENT_LIST_WIDTH_DESKTOP
  return narrowBandWidth(
    viewportWidthPx,
    INTENT_LIST_WIDTH_DESKTOP,
    INTENT_LIST_NARROW_VW_RATIO,
    INTENT_LIST_NARROW_MIN_WIDTH,
  )
}

export function resolveIntentListCollapsedWidth(viewportWidthPx: number): number {
  if (viewportWidthPx > INTENT_LIST_NARROW_BREAKPOINT) return INTENT_LIST_WIDTH_COLLAPSED
  return narrowBandWidth(
    viewportWidthPx,
    INTENT_LIST_WIDTH_COLLAPSED,
    INTENT_LIST_COLLAPSED_NARROW_VW_RATIO,
    INTENT_LIST_COLLAPSED_NARROW_MIN_WIDTH,
  )
}

export function maxIntentListWidth(params: {
  defaultW: number
  containerWidth: number
  detailMin?: number
  splitter?: number
}): number {
  const detailMin = params.detailMin ?? INTENT_DETAIL_MIN_WIDTH
  const splitter = params.splitter ?? INTENT_LIST_SPLITTER_WIDTH
  const capByDetail = params.containerWidth - splitter - detailMin
  const capByRatio = params.defaultW * 2
  return Math.min(capByRatio, capByDetail)
}

export function clampIntentListWidth(
  px: number,
  params: {
    defaultW: number
    containerWidth: number
    detailMin?: number
    splitter?: number
  },
): number {
  const min = params.defaultW
  const max = Math.max(min, maxIntentListWidth(params))
  return Math.min(max, Math.max(min, Math.round(px)))
}
