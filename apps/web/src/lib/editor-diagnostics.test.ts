import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { editorDiagnosticLines, editorDiagnosticsField, groupDiagnosticsByLine, setEditorDiagnostics } from './editor-diagnostics'

test('diagnostics: grouped per line with the worst severity, invalid lines dropped', () => {
  const grouped = groupDiagnosticsByLine([
    { line: 3, severity: 'warning', message: 'w' },
    { line: 3, severity: 'error', message: 'e' },
    { line: 3, severity: 'error', message: 'e' },
    { line: 1, severity: 'warning', message: 'first' },
    { line: 0, severity: 'error', message: 'zero' },
    { line: 9, severity: 'error', message: 'past the end' },
    { line: 2.5, severity: 'error', message: 'fraction' },
  ], 5)
  assert.deepEqual(grouped, [
    { line: 1, severity: 'warning', messages: ['first'] },
    { line: 3, severity: 'error', messages: ['w', 'e'] },
  ])
})

test('diagnostics: markers follow edits and are replaced by the next set', () => {
  let state = EditorState.create({ doc: 'a\nb\nc\nd', extensions: [editorDiagnosticsField] })
  const build1 = { key: 'build-1:main.tex', items: [{ line: 3, severity: 'error' as const, message: 'bad c' }] }
  state = state.update({ effects: setEditorDiagnostics.of(build1) }).state
  const lineOf = (s: EditorState) => editorDiagnosticLines(s).map((item) => s.doc.lineAt(item.from).number)
  assert.deepEqual(lineOf(state), [3])

  // Inserting a line above moves the marker down with its text.
  state = state.update({ changes: { from: 0, insert: 'new\n' } }).state
  assert.deepEqual(lineOf(state), [4])
  assert.equal(state.doc.lineAt(editorDiagnosticLines(state)[0].from).text, 'c')

  // The same set again (e.g. after switching files and back) keeps the mapped position.
  state = state.update({ effects: setEditorDiagnostics.of({ ...build1, items: [...build1.items] }) }).state
  assert.deepEqual(lineOf(state), [4])

  // A new build replaces it with its own line numbers.
  state = state.update({ effects: setEditorDiagnostics.of({ key: 'build-2:main.tex', items: [{ line: 1, severity: 'warning', message: 'w' }] }) }).state
  assert.deepEqual(lineOf(state), [1])

  state = state.update({ effects: setEditorDiagnostics.of({ key: '', items: [] }) }).state
  assert.deepEqual(editorDiagnosticLines(state), [])
})
