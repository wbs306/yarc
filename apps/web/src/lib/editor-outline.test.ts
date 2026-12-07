import assert from 'node:assert/strict'
import test from 'node:test'
import { outlineSections } from './editor-outline'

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
