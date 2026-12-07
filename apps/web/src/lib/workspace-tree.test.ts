import assert from 'node:assert/strict'
import test from 'node:test'
import type { FileNode } from '@yarc/shared'
import { findWorkspaceNode, mergeWorkspaceTree, replaceWorkspaceDirectoryChildren, workspaceRefreshTarget } from './workspace-tree'

const file = (path: string, size = 1): FileNode => ({ name: path.split('/').at(-1)!, path, type: 'file', size })
const dir = (path: string, children?: FileNode[]): FileNode => ({ name: path.split('/').at(-1)!, path, type: 'directory', children })

const tree = () => [
  dir('paper', [
    file('paper/main.tex'),
    dir('paper/sections', [file('paper/sections/intro.tex')]),
    dir('paper/figures'),
  ]),
  dir('notes', [file('notes/a.md')]),
  file('README.md'),
]

test('refreshing a directory keeps expanded subdirectories loaded', () => {
  const nodes = tree()
  const fresh = [file('paper/main.tex', 2), dir('paper/sections'), dir('paper/figures'), file('paper/new.tex')]
  const next = replaceWorkspaceDirectoryChildren(nodes, 'paper', fresh)
  assert.deepEqual(findWorkspaceNode(next, 'paper/sections')?.children?.map(node => node.path), ['paper/sections/intro.tex'])
  assert.equal(findWorkspaceNode(next, 'paper/main.tex')?.size, 2)
  assert.ok(findWorkspaceNode(next, 'paper/new.tex'))
  // Unrelated branches and unchanged nodes keep their identity.
  assert.equal(next[1], nodes[1])
  assert.equal(next[2], nodes[2])
  assert.equal(findWorkspaceNode(next, 'paper/sections'), findWorkspaceNode(nodes, 'paper/sections'))
})

test('an unchanged listing returns the previous arrays', () => {
  const nodes = tree()
  const fresh = [file('paper/main.tex'), dir('paper/sections'), dir('paper/figures')]
  assert.equal(replaceWorkspaceDirectoryChildren(nodes, 'paper', fresh), nodes)
  assert.equal(mergeWorkspaceTree([dir('paper'), dir('notes'), file('README.md')], nodes), nodes)
})

test('removed entries disappear from a refreshed listing', () => {
  const next = mergeWorkspaceTree([dir('paper'), file('README.md')], tree())
  assert.deepEqual(next.map(node => node.path), ['paper', 'README.md'])
  assert.equal(next[0].children?.length, 3)
})

test('refresh targets the nearest loaded directory', () => {
  const nodes = tree()
  assert.equal(workspaceRefreshTarget(nodes, 'paper/sections/intro.tex'), 'paper/sections')
  assert.equal(workspaceRefreshTarget(nodes, 'paper/sections'), 'paper/sections')
  // paper/figures is not loaded: its parent listing is enough.
  assert.equal(workspaceRefreshTarget(nodes, 'paper/figures/plot.png'), 'paper')
  assert.equal(workspaceRefreshTarget(nodes, 'new-dir/deep/file.md'), '')
  assert.equal(workspaceRefreshTarget(nodes, 'README.md'), '')
})
