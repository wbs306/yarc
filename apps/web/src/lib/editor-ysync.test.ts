import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState, type Transaction } from '@codemirror/state'
import { history, undo, redo } from '@codemirror/commands'
import * as Y from 'yjs'
import { applyChangesToYText, minimalTextChange, nonHistoryAnnotations, yDeltaToChanges, type YTextDelta } from './editor-ysync'

function textOf(content: string) {
  const doc = new Y.Doc()
  const ytext = doc.getText('content')
  ytext.insert(0, content)
  return ytext
}

function run(state: EditorState, command: typeof undo) {
  let next = state
  command({ state, dispatch: (tr: Transaction) => { next = tr.state } })
  return next
}

test('local multi-range edits reach the Y.Text in order', () => {
  const ytext = textOf('alpha beta gamma')
  const state = EditorState.create({ doc: ytext.toString() })
  const tr = state.update({ changes: [
    { from: 0, to: 5, insert: 'A' },
    { from: 6, to: 10, insert: 'BETA!' },
    { from: 16, insert: ' delta' },
  ] })
  applyChangesToYText(ytext, tr.changes, 'local')
  assert.equal(ytext.toString(), tr.state.doc.toString())
  assert.equal(ytext.toString(), 'A BETA! gamma delta')
})

test('remote Y.Text deltas map onto the editor document', () => {
  const ytext = textOf('line one\nline two\nline three')
  let state = EditorState.create({ doc: ytext.toString() })
  ytext.observe((event) => {
    state = state.update({ changes: yDeltaToChanges(event.delta as YTextDelta) }).state
  })
  ytext.doc!.transact(() => {
    ytext.delete(5, 3)
    ytext.insert(5, '1')
    ytext.insert(ytext.length, '\nline four')
  }, 'server')
  assert.equal(state.doc.toString(), ytext.toString())
})

test('undo only reverts local edits and keeps interleaved remote edits', () => {
  let state = EditorState.create({ doc: 'intro\nbody', extensions: [history()] })
  // Local edit at the end.
  state = state.update({ changes: { from: state.doc.length, insert: ' (mine)' }, userEvent: 'input.type' }).state
  // Agent edit at the start, mirrored from the Y.Text.
  state = state.update({ changes: { from: 0, insert: '# ' }, annotations: nonHistoryAnnotations() }).state
  assert.equal(state.doc.toString(), '# intro\nbody (mine)')

  state = run(state, undo)
  assert.equal(state.doc.toString(), '# intro\nbody')
  state = run(state, redo)
  assert.equal(state.doc.toString(), '# intro\nbody (mine)')
})

test('minimal text changes preserve the shared prefix and suffix', () => {
  assert.equal(minimalTextChange('same', 'same'), null)
  assert.deepEqual(minimalTextChange('hello world', 'hello brave world'), { from: 6, to: 6, insert: 'brave ' })
  assert.deepEqual(minimalTextChange('abcabc', 'abc'), { from: 3, to: 6, insert: '' })
  assert.deepEqual(minimalTextChange('', 'new'), { from: 0, to: 0, insert: 'new' })
  for (const [a, b] of [['aaa', 'aa'], ['x\ny\nz', 'x\nz'], ['中文测试', '中文的测试']]) {
    const change = minimalTextChange(a, b)!
    assert.equal(a.slice(0, change.from) + change.insert + a.slice(change.to), b)
  }
})
