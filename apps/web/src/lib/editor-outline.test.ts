import assert from 'node:assert/strict'
import test from 'node:test'
import { documentSymbols, outlineSections } from './editor-outline'

test('markdown headings skip fenced code blocks', () => {
  const lines = [
    '# Title',
    'text',
    '```sh',
    '# not a heading',
    '```',
    '## Method',
    '#### Detail',
    '#hashtag',
  ]
  assert.deepEqual(outlineSections(lines, 'markdown'), [
    { line: 1, level: 1 },
    { line: 6, level: 2 },
    { line: 7, level: 3 },
  ])
})

test('latex sectioning commands become landmarks; comments do not', () => {
  const lines = [
    '\\documentclass{article}',
    '\\section{Introduction}',
    '% \\section{Old}',
    '  \\subsection*{Setup}',
    '\\subsubsection[short]{Long title}',
  ]
  assert.deepEqual(outlineSections(lines, 'latex'), [
    { line: 2, level: 1 },
    { line: 4, level: 2 },
    { line: 5, level: 3 },
  ])
})

test('other languages have no outline', () => {
  assert.deepEqual(outlineSections(['# comment'], 'python'), [])
})

test('latex symbols: sections with titles, floats with captions and labels', () => {
  const symbols = documentSymbols([
    '\\section{Introduction}\\label{sec:intro}',
    '% \\section{Commented}',
    '\\subsection*[Short]{A \\emph{Long} Title}',
    '\\begin{figure}[t]',
    '  \\caption{Overview of {the} system}',
    '  \\label{fig:overview}',
    '\\end{figure}',
    '\\begin{table}\\caption{}\\end{table}',
    '\\caption{Loose}',
  ], 'latex')
  assert.deepEqual(symbols, [
    { line: 1, kind: 'section', level: 1, title: 'Introduction' },
    { line: 1, kind: 'label', level: 2, title: 'sec:intro' },
    { line: 3, kind: 'section', level: 2, title: 'A Long Title' },
    { line: 5, kind: 'figure', level: 3, title: 'Overview of the system' },
    { line: 6, kind: 'label', level: 3, title: 'fig:overview' },
    { line: 8, kind: 'caption', level: 3, title: '（无标题）' },
    { line: 9, kind: 'caption', level: 3, title: 'Loose' },
  ])
})

test('markdown symbols: heading titles without markers', () => {
  assert.deepEqual(documentSymbols(['# Title #', 'text', '```', '# code', '```', '### Deep'], 'markdown'), [
    { line: 1, kind: 'section', level: 1, title: 'Title' },
    { line: 6, kind: 'section', level: 3, title: 'Deep' },
  ])
  assert.deepEqual(documentSymbols(['x'], 'python'), [])
})
