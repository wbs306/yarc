import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_PROSE_MAX_LINE_WIDTH,
  EDITOR_SETTINGS_VERSION,
  normalizeProseMaxLineWidth,
  stepProseMaxLineWidth,
} from './prose-line-width'

test('prose line width: invalid values fall back to the default, 0 disables, others clamp', () => {
  const v = EDITOR_SETTINGS_VERSION
  assert.equal(normalizeProseMaxLineWidth(undefined, v), DEFAULT_PROSE_MAX_LINE_WIDTH)
  assert.equal(normalizeProseMaxLineWidth(undefined, undefined), DEFAULT_PROSE_MAX_LINE_WIDTH)
  assert.equal(normalizeProseMaxLineWidth('96', v), DEFAULT_PROSE_MAX_LINE_WIDTH)
  assert.equal(normalizeProseMaxLineWidth(Number.NaN, v), DEFAULT_PROSE_MAX_LINE_WIDTH)
  assert.equal(normalizeProseMaxLineWidth(0, v), 0)
  assert.equal(normalizeProseMaxLineWidth(-4, v), 0)
  assert.equal(normalizeProseMaxLineWidth(20, v), 60)
  assert.equal(normalizeProseMaxLineWidth(500, v), 140)
  assert.equal(normalizeProseMaxLineWidth(97.4, v), 97)
})

test('prose line width: an unversioned 88 is the old default and moves to the new one', () => {
  assert.equal(DEFAULT_PROSE_MAX_LINE_WIDTH > 88, true)
  assert.equal(normalizeProseMaxLineWidth(88, undefined), DEFAULT_PROSE_MAX_LINE_WIDTH)
  assert.equal(normalizeProseMaxLineWidth(88, 1), DEFAULT_PROSE_MAX_LINE_WIDTH)
  // Other unversioned values were chosen by the user.
  assert.equal(normalizeProseMaxLineWidth(80, undefined), 80)
  assert.equal(normalizeProseMaxLineWidth(0, undefined), 0)
  // Once versioned, 88 is a deliberate choice.
  assert.equal(normalizeProseMaxLineWidth(88, EDITOR_SETTINGS_VERSION), 88)
  assert.equal(normalizeProseMaxLineWidth(88, EDITOR_SETTINGS_VERSION + 1), 88)
})

test('prose line width: quick steps snap to the grid and wrap through "no limit"', () => {
  assert.equal(stepProseMaxLineWidth(100, 1), 104)
  assert.equal(stepProseMaxLineWidth(100, -1), 96)
  assert.equal(stepProseMaxLineWidth(102, 1), 104)
  assert.equal(stepProseMaxLineWidth(102, -1), 100)
  assert.equal(stepProseMaxLineWidth(62, -1), 60)
  assert.equal(stepProseMaxLineWidth(60, -1), 60)
  assert.equal(stepProseMaxLineWidth(138, 1), 140)
  assert.equal(stepProseMaxLineWidth(140, 1), 0)
  assert.equal(stepProseMaxLineWidth(0, -1), 140)
  assert.equal(stepProseMaxLineWidth(0, 1), 0)
})
