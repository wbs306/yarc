import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state'
import { history, toggleLineComment, undo } from '@codemirror/commands'
import { closeLatexEnvironment, continueLatexItem, wrapLatexCommand } from './latex-keymap'

function run(state: EditorState, command: StateCommand) {
  let next = state
  command({ state, dispatch: transaction => { next = transaction.state } })
  return next
}

for (const command of ['textbf', 'textit', 'underline']) {
  test(`${command}: wraps selection and supports undo`, () => {
    const state = EditorState.create({ doc: '你好 world', selection: { anchor: 2, head: 0 }, extensions: [history()] })
    const next = run(state, wrapLatexCommand(command))
    assert.equal(next.doc.toString(), `\\${command}{你好} world`)
    assert.equal(next.sliceDoc(next.selection.main.from, next.selection.main.to), '你好')
    assert.ok(next.selection.main.anchor > next.selection.main.head)
    assert.equal(run(next, undo).doc.toString(), state.doc.toString())
  })
}

test('empty selection puts the caret inside braces', () => {
  const next = run(EditorState.create(), wrapLatexCommand('textbf'))
  assert.equal(next.doc.toString(), '\\textbf{}')
  assert.equal(next.selection.main.head, 8)
  assert.ok(next.selection.main.empty)
})

test('multiple selections are mapped independently', () => {
  const state = EditorState.create({
    doc: 'a b',
    selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.cursor(3)]),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  })
  const next = run(state, wrapLatexCommand('textit'))
  assert.equal(next.doc.toString(), '\\textit{a} b\\textit{}')
  assert.equal(next.selection.ranges.length, 2)
  assert.equal(next.selection.ranges[1].head, next.doc.length - 1)
})

test('line comments toggle across selected lines without touching the next line', () => {
  const state = EditorState.create({
    doc: '  first\n  second\nthird',
    selection: { anchor: 0, head: 17 },
    extensions: [EditorState.languageData.of(() => [{ commentTokens: { line: '%' } }])],
  })
  const commented = run(state, toggleLineComment)
  assert.equal(commented.doc.toString(), '  % first\n  % second\nthird')
  assert.equal(run(commented, toggleLineComment).doc.toString(), state.doc.toString())
})

test('line comments work at a cursor and preserve escaped percent signs', () => {
  const state = EditorState.create({
    doc: 'cost \\% value',
    extensions: [EditorState.languageData.of(() => [{ commentTokens: { line: '%' } }])],
  })
  const commented = run(state, toggleLineComment)
  assert.equal(commented.doc.toString(), '% ' + state.doc.toString())
  assert.equal(run(commented, toggleLineComment).doc.toString(), state.doc.toString())
})

test('readonly documents are not changed', () => {
  const state = EditorState.create({ doc: 'text', extensions: [EditorState.readOnly.of(true)] })
  assert.equal(run(state, wrapLatexCommand('textbf')), state)
})

// "|" marks the caret.
function enter(doc: string, command: StateCommand) {
  const head = doc.indexOf('|')
  let state = EditorState.create({ doc: doc.replace('|', ''), selection: { anchor: head } })
  const handled = command({ state, dispatch: (tr) => { state = tr.state } })
  const text = state.doc.toString()
  const caret = state.selection.main.head
  return { handled, result: `${text.slice(0, caret)}|${text.slice(caret)}` }
}

test('Enter after \\begin{env} adds the matching \\end with the caret inside', () => {
  assert.deepEqual(enter('\\begin{figure}[t]|', closeLatexEnvironment), {
    handled: true,
    result: '\\begin{figure}[t]\n  |\n\\end{figure}',
  })
  assert.deepEqual(enter('  \\begin{itemize}|', closeLatexEnvironment), {
    handled: true,
    result: '  \\begin{itemize}\n    \\item |\n  \\end{itemize}',
  })
  assert.equal(enter('\\begin{tabular}{ll}|', closeLatexEnvironment).result, '\\begin{tabular}{ll}\n  |\n\\end{tabular}')
})

test('Enter after \\begin{env} leaves closed environments and other lines alone', () => {
  assert.equal(enter('\\begin{figure}|\n  x\n\\end{figure}', closeLatexEnvironment).handled, false)
  // A nested environment of the same name: the shallower \end is the outer one.
  assert.equal(enter('\\begin{itemize}\n  \\begin{itemize}|\n\\end{itemize}', closeLatexEnvironment).handled, true)
  assert.equal(enter('\\begin{figure} text|', closeLatexEnvironment).handled, false)
  assert.equal(enter('\\begin{figure}| tail', closeLatexEnvironment).handled, false)
  assert.equal(enter('% \\begin{figure}|', closeLatexEnvironment).handled, false)
})

test('Enter on an \\item line continues the list; on an empty item it leaves it', () => {
  assert.deepEqual(enter('  \\item first|', continueLatexItem), { handled: true, result: '  \\item first\n  \\item |' })
  assert.deepEqual(enter('  \\item fi|rst', continueLatexItem), { handled: true, result: '  \\item fi\n  \\item |rst' })
  assert.deepEqual(enter('\\item[a)] x|', continueLatexItem), { handled: true, result: '\\item[a)] x\n\\item |' })
  assert.deepEqual(enter('    \\item |', continueLatexItem), { handled: true, result: '  |' })
  assert.equal(enter('  \\it|em text', continueLatexItem).handled, false)
  assert.equal(enter('\\itemsep 2pt|', continueLatexItem).handled, false)
  assert.equal(enter('plain text|', continueLatexItem).handled, false)
})
