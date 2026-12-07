import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cappedFitZoom,
  clampSplitRatio,
  fitWidthZoom,
  parseStoredSplitRatio,
  splitRatioFromPointer,
  splitRatioFromSizes,
  zoomLevelsMatch,
} from './split-layout'

test('stored split ratio: missing or invalid means automatic sizing', () => {
  assert.equal(parseStoredSplitRatio(null), null)
  assert.equal(parseStoredSplitRatio(''), null)
  assert.equal(parseStoredSplitRatio('auto'), null)
  assert.equal(parseStoredSplitRatio('abc'), null)
  assert.equal(parseStoredSplitRatio('42.5'), 42.5)
  assert.equal(parseStoredSplitRatio('95'), 80)
  assert.equal(parseStoredSplitRatio('3'), 20)
})

test('clampSplitRatio keeps both panes usable', () => {
  assert.equal(clampSplitRatio(10), 20)
  assert.equal(clampSplitRatio(50), 50)
  assert.equal(clampSplitRatio(99), 80)
})

test('pointer ratio honours the editor side', () => {
  const base = { start: 100, size: 1010, dividerSize: 10 }
  // Divider centred at 400px into a 1000px track.
  assert.equal(splitRatioFromPointer({ ...base, pointer: 505, editorFirst: true }), 40)
  assert.equal(splitRatioFromPointer({ ...base, pointer: 505, editorFirst: false }), 60)
  assert.equal(splitRatioFromPointer({ ...base, pointer: 0, editorFirst: true }), 20)
  assert.equal(splitRatioFromPointer({ ...base, pointer: 5000, editorFirst: true }), 80)
})

test('ratio from measured sizes', () => {
  assert.equal(splitRatioFromSizes(300, 700), 30)
  assert.equal(splitRatioFromSizes(0, 0), 50)
})

test('fit-width zoom matches EmbedPDF and the cap leaves margins', () => {
  assert.equal(fitWidthZoom(1244, 10, 612), 2)
  assert.equal(fitWidthZoom(10, 10, 612), null)
  assert.equal(fitWidthZoom(800, 10, 0), null)
  assert.equal(cappedFitZoom(2, 1.5), 1.5)
  assert.equal(cappedFitZoom(1.2, 1.5), 1.2)
  assert.equal(cappedFitZoom(2, 0), 2)
  assert.ok(zoomLevelsMatch(1.5, 1.499))
  assert.ok(!zoomLevelsMatch(1.5, 1.45))
})
