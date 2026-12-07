import assert from 'node:assert/strict'
import test from 'node:test'
import { Text } from '@codemirror/state'
import { resolveGotoLine } from './editor-goto-line'

const doc = Text.of(Array.from({ length: 100 }, (_, i) => `line ${i + 1}`))
const lineStart = (n: number) => doc.line(n).from

test('absolute lines and columns', () => {
  assert.equal(resolveGotoLine('10', doc, 1), lineStart(10))
  assert.equal(resolveGotoLine(' 10:3 ', doc, 1), lineStart(10) + 2)
  // Columns clamp to the line length; lines clamp to the document.
  assert.equal(resolveGotoLine('10:999', doc, 1), doc.line(10).to)
  assert.equal(resolveGotoLine('1000', doc, 1), lineStart(100))
  assert.equal(resolveGotoLine('0', doc, 5), lineStart(1))
})

test('relative lines and percentages', () => {
  assert.equal(resolveGotoLine('+5', doc, 20), lineStart(25))
  assert.equal(resolveGotoLine('-5', doc, 20), lineStart(15))
  assert.equal(resolveGotoLine('50%', doc, 1), lineStart(50))
  assert.equal(resolveGotoLine(':4', doc, 7), lineStart(7) + 3)
})

test('invalid input', () => {
  for (const query of ['', 'abc', '10:x', '+', '1.5']) assert.equal(resolveGotoLine(query, doc, 1), null)
})
