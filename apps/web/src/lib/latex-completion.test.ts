import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LATEX_COMMANDS,
  LATEX_ENVIRONMENTS,
  citationCompletionItems,
  filterLatexCompletionItems,
  labelCompletionItems,
  macroCompletionItems,
  withExtraCompletionItems,
} from './latex-completion'

test('latex completion: built-in labels are unique', () => {
  for (const items of [LATEX_COMMANDS, LATEX_ENVIRONMENTS]) {
    const labels = items.map((item) => item.label)
    assert.equal(new Set(labels).size, labels.length)
  }
})

test('latex completion: prefix matches rank first, search text also matches', () => {
  const items = filterLatexCompletionItems(LATEX_COMMANDS, 'ref')
  assert.equal(items[0].label, '\\ref')
  assert.ok(items.some((item) => item.label === '\\eqref'))
  assert.ok(items.findIndex((item) => item.label === '\\eqref') > items.findIndex((item) => item.label === '\\ref'))

  const citations = citationCompletionItems([
    { key: 'smith2020', type: 'article', file: 'refs.bib', author: 'Smith et al.', year: '2020', title: 'Neural Everything' },
    { key: 'lee21', type: 'misc', file: 'refs.bib' },
  ])
  assert.deepEqual(filterLatexCompletionItems(citations, 'neural').map((item) => item.label), ['smith2020'])

  // A user macro named exactly as typed beats built-ins sharing the prefix.
  const withMacro = withExtraCompletionItems(LATEX_COMMANDS, macroCompletionItems([{ name: 'R', kind: 'command', args: 0, file: '' }], 'command'))
  const ranked = filterLatexCompletionItems(withMacro, 'R').map((item) => item.label)
  assert.equal(ranked[0], '\\R')
  assert.ok(ranked.indexOf('\\Rightarrow') < ranked.indexOf('\\ref'))
  assert.equal(citations[0].detail, 'Smith et al. 2020 · Neural Everything')
  assert.equal(citations[1].detail, 'refs.bib')
})

test('latex completion: environments close themselves, lists start with an item', () => {
  const figure = LATEX_ENVIRONMENTS.find((item) => item.label === 'figure')!
  assert.equal(figure.insert, 'figure}\n  \n\\end{figure}')
  assert.equal(figure.insert.slice(0, figure.cursorOffset), 'figure}\n  ')
  const itemize = LATEX_ENVIRONMENTS.find((item) => item.label === 'itemize')!
  assert.equal(itemize.insert.slice(0, itemize.cursorOffset), 'itemize}\n  \\item ')
  assert.equal(itemize.insert.slice(itemize.cursorOffset ?? 0), '\n\\end{itemize}')
})

test('latex completion: project symbols become items', () => {
  const macros = [
    { name: 'norm', kind: 'command' as const, args: 1, file: 'macros.sty' },
    { name: 'R', kind: 'command' as const, args: 0, file: '' },
    { name: 'proofsketch', kind: 'environment' as const, args: 1, file: 'main.tex' },
  ]
  const commands = macroCompletionItems(macros, 'command')
  assert.deepEqual(commands.map((item) => [item.label, item.insert, item.cursorOffset, item.detail]), [
    ['\\norm', '\\norm{}', 6, '自定义 · macros.sty'],
    ['\\R', '\\R', 2, '自定义'],
  ])
  assert.deepEqual(macroCompletionItems(macros, 'environment').map((item) => item.label), ['proofsketch'])

  const labels = labelCompletionItems([{ key: 'fig:a', file: 'sec/a.tex', line: 4 }])
  assert.equal(labels[0].detail, 'sec/a.tex:4')
  assert.equal(labelCompletionItems([{ key: 'x', file: '', line: 2 }], true)[0].detail, '当前文件 第 2 行')

  const merged = withExtraCompletionItems(LATEX_COMMANDS, [...commands, { ...commands[0], detail: 'dup' }])
  assert.equal(merged.length, LATEX_COMMANDS.length + 2)
})
