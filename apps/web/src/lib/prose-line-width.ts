// Wrap width for prose sources (LaTeX / Markdown editor), in characters.
// 0 means no limit: wrap at the pane width.

export const PROSE_MAX_LINE_WIDTH_RANGE = { min: 60, max: 140 } as const
export const DEFAULT_PROSE_MAX_LINE_WIDTH = 100
/** Step of the quick −/+ control in the layout menu (the settings slider uses 2). */
export const PROSE_MAX_LINE_WIDTH_STEP = 4

/**
 * Version of the stored editor settings. Settings without a version were
 * written while the default width was 88; an untouched 88 there is the old
 * default rather than a choice, so it moves to the current default.
 */
export const EDITOR_SETTINGS_VERSION = 2
const UNVERSIONED_DEFAULT_PROSE_MAX_LINE_WIDTH = 88

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * 0 disables the limit; anything else is clamped to the supported range.
 * `settingsVersion` is the stored `editor.version` (undefined for old settings).
 */
export function normalizeProseMaxLineWidth(value: unknown, settingsVersion: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PROSE_MAX_LINE_WIDTH
  if (value <= 0) return 0
  const versioned = typeof settingsVersion === 'number' && settingsVersion >= EDITOR_SETTINGS_VERSION
  if (!versioned && value === UNVERSIONED_DEFAULT_PROSE_MAX_LINE_WIDTH) return DEFAULT_PROSE_MAX_LINE_WIDTH
  return clamp(Math.round(value), PROSE_MAX_LINE_WIDTH_RANGE.min, PROSE_MAX_LINE_WIDTH_RANGE.max)
}

/**
 * Quick −/+ adjustment: snaps to multiples of the step inside the range.
 * "+" at the maximum turns the limit off; "−" from no limit starts at the maximum.
 */
export function stepProseMaxLineWidth(current: number, direction: 1 | -1): number {
  const { min, max } = PROSE_MAX_LINE_WIDTH_RANGE
  const step = PROSE_MAX_LINE_WIDTH_STEP
  if (current <= 0) return direction < 0 ? max : 0
  if (direction > 0) return current >= max ? 0 : Math.min(max, (Math.floor(current / step) + 1) * step)
  return Math.max(min, (Math.ceil(current / step) - 1) * step)
}
