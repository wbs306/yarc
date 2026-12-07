import assert from 'node:assert/strict'
import test from 'node:test'
import { STREAM_DRAIN_MS, safeRevealEnd, streamRevealCount } from './stream-pacing'

const FRAME = 1000 / 60

// Reveal `backlog` characters that arrived at once; returns per-frame counts.
const drain = (backlog: number) => {
  const counts: number[] = []
  let left = backlog
  let remaining = STREAM_DRAIN_MS
  while (left > 0) {
    const count = streamRevealCount(left, FRAME, remaining)
    counts.push(count)
    left -= count
    remaining -= FRAME
  }
  return counts
}

test('any burst drains within the deadline at 60fps', () => {
  for (const backlog of [1, 3, 40, 120, 2000, 20000]) {
    const frames = drain(backlog).length
    assert.ok(frames * FRAME <= STREAM_DRAIN_MS + FRAME, `${backlog} chars took ${frames} frames`)
  }
})

test('bursts are revealed evenly, not front-loaded', () => {
  const counts = drain(600)
  const max = Math.max(...counts)
  const min = Math.min(...counts.slice(0, -1))
  assert.ok(max - min <= 2, `uneven reveal: ${counts.join(',')}`)
})

test('small backlogs reveal at least one character per frame', () => {
  assert.equal(streamRevealCount(0, FRAME, 200), 0)
  assert.equal(streamRevealCount(3, FRAME, 200), 1)
})

test('a missed deadline (hidden tab) reveals everything at once', () => {
  assert.equal(streamRevealCount(500, 1000, 200), 500)
})

test('surrogate pairs are not split', () => {
  const text = 'a😀b'
  assert.equal(safeRevealEnd(text, 1), 1)
  assert.equal(safeRevealEnd(text, 2), 3)
  assert.equal(safeRevealEnd(text, 10), 4)
})
