import assert from 'node:assert/strict'
import test from 'node:test'
import { latexSourceWorkspacePath } from './latex-source-path'

test('latex source path: Project builds report Project-relative paths', () => {
  const options = { project: true, entryPath: 'paper/main.tex' }
  assert.equal(latexSourceWorkspacePath('paper/sections/intro.tex', options), 'paper/sections/intro.tex')
  assert.equal(latexSourceWorkspacePath('./paper//main.tex', options), 'paper/main.tex')
  assert.equal(latexSourceWorkspacePath('/paper/main.tex', options), 'paper/main.tex')
})

test('latex source path: Files builds are relative to the entry directory', () => {
  assert.equal(latexSourceWorkspacePath('sections/intro.tex', { project: false, entryPath: 'notes/paper/main.tex' }), 'notes/paper/sections/intro.tex')
  assert.equal(latexSourceWorkspacePath('main.tex', { project: false, entryPath: 'main.tex' }), 'main.tex')
})

test('latex source path: empty or escaping paths are rejected', () => {
  const options = { project: true, entryPath: 'main.tex' }
  assert.equal(latexSourceWorkspacePath('', options), null)
  assert.equal(latexSourceWorkspacePath('./', options), null)
  assert.equal(latexSourceWorkspacePath('../other/main.tex', options), null)
  assert.equal(latexSourceWorkspacePath('a/../../b.tex', options), null)
})
