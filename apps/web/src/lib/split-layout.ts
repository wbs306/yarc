// Pure helpers for the editor/preview split panes and the auto-fitted PDF zoom.

export const SPLIT_RATIO_MIN = 20
export const SPLIT_RATIO_MAX = 80

export const clampSplitRatio = (ratio: number) => Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio))

/** A stored manual ratio, or null for automatic sizing (missing / invalid / "auto"). */
export function parseStoredSplitRatio(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'auto') return null
  const value = Number(raw)
  return Number.isFinite(value) ? clampSplitRatio(value) : null
}

export interface SplitPointerInput {
  /** Pointer coordinate along the split axis (clientX / clientY). */
  pointer: number
  /** Start of the split container along the axis (rect.left / rect.top). */
  start: number
  /** Size of the split container along the axis. */
  size: number
  dividerSize: number
  /** The editor is the first pane (left / top). */
  editorFirst: boolean
}

/** Editor share in percent for a divider dragged to `pointer`. */
export function splitRatioFromPointer({ pointer, start, size, dividerSize, editorFirst }: SplitPointerInput) {
  const total = Math.max(1, size - dividerSize)
  const beforeDivider = Math.min(total, Math.max(0, pointer - start - dividerSize / 2))
  const editorSize = editorFirst ? beforeDivider : total - beforeDivider
  return clampSplitRatio(editorSize / total * 100)
}

/** Editor share in percent from measured pane sizes (used to leave auto mode). */
export function splitRatioFromSizes(editorSize: number, otherSize: number) {
  const total = editorSize + otherSize
  if (!(total > 0)) return 50
  return clampSplitRatio(editorSize / total * 100)
}

/**
 * Zoom that fits the widest page into the viewport, like EmbedPDF's FitWidth
 * (`viewportGap` is applied on both sides).
 */
export function fitWidthZoom(viewportWidth: number, viewportGap: number, maxPageWidth: number) {
  const available = viewportWidth - 2 * viewportGap
  if (!(available > 0) || !(maxPageWidth > 0)) return null
  return available / maxPageWidth
}

/**
 * Automatic zoom for a wide preview pane: fit the width, but never beyond
 * `maxZoom` so surplus width becomes margin instead of an oversized page.
 * `maxZoom <= 0` disables the cap.
 */
export function cappedFitZoom(fitZoom: number, maxZoom: number) {
  if (!(maxZoom > 0)) return fitZoom
  return Math.min(fitZoom, maxZoom)
}

/** EmbedPDF stores numeric zoom levels truncated to three decimals. */
export const zoomLevelsMatch = (a: number, b: number) => Math.abs(a - b) < 0.002
