import assert from 'node:assert/strict'
import test from 'node:test'
import { itemOffsets, visibleRange } from './virtual-list'

test('prefix offsets use measured heights and estimates for unseen rows', () => {
  assert.deepEqual(itemOffsets(['a', 'b', 'c'], new Map([['b', 350]]), 200), [0, 200, 550, 750])
})

test('an empty list and positions beyond the end are bounded', () => {
  assert.deepEqual(visibleRange([0], 0, 900), { start: 0, end: 0, before: 0, after: 0 })
  assert.deepEqual(visibleRange([0, 200, 400], 5000, 900), { start: 2, end: 2, before: 400, after: 0 })
})

test('scrolling a large list renders only the viewport plus overscan', () => {
  const offsets = itemOffsets(Array.from({ length: 10_000 }, (_, index) => String(index)), new Map(), 200)
  assert.deepEqual(visibleRange(offsets, 100_000, 800, 400), {
    start: 498, end: 507, before: 99_600, after: 1_898_600,
  })
})

test('expanded rows, exact boundaries and the final row remain reachable', () => {
  const offsets = [0, 100, 1100, 1200, 1300]
  assert.deepEqual(visibleRange(offsets, 100, 200, 0), { start: 1, end: 2, before: 100, after: 200 })
  assert.deepEqual(visibleRange(offsets, 1200, 200, 0), { start: 3, end: 4, before: 1200, after: 0 })
})
