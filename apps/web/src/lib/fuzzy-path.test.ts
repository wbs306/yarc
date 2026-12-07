import assert from 'node:assert/strict'
import test from 'node:test'
import { fuzzyMatchPath, rankFuzzyPaths } from './fuzzy-path'

const rank = (query: string, paths: string[]) => paths
  .map(path => ({ path, match: fuzzyMatchPath(query, path) }))
  .filter(item => item.match)
  .sort((a, b) => b.match!.score - a.match!.score)
  .map(item => item.path)

test('file names outrank directory matches', () => {
  assert.deepEqual(rank('main', ['main/notes.md', 'paper/main.tex', 'src/domain.ts']), [
    'paper/main.tex',
    'src/domain.ts',
    'main/notes.md',
  ])
})

test('prefixes and consecutive characters rank first', () => {
  assert.equal(rank('intro', ['sections/introduction.tex', 'notes/in-trouble.md'])[0], 'sections/introduction.tex')
})

test('subsequences across the path match; missing characters do not', () => {
  const match = fuzzyMatchPath('psm', 'paper/sections/method.tex')
  assert.ok(match)
  assert.deepEqual(match.positions, [0, 6, 15])
  assert.equal(fuzzyMatchPath('xyz', 'paper/main.tex'), null)
})

test('matching is case-insensitive and ignores spaces', () => {
  assert.ok(fuzzyMatchPath('Main TEX', 'paper/main.tex'))
  assert.deepEqual(fuzzyMatchPath('', 'a.md'), { score: 0, positions: [] })
})

test('rankFuzzyPaths de-duplicates by key, favours recent files and limits results', () => {
  const items = [
    { key: 'a', path: 'paper/intro.tex' },
    { key: 'b', path: 'notes/intro.tex', recent: true },
    { key: 'a', path: 'paper/intro.tex' },
    { key: 'c', path: 'other/readme.md' },
  ]
  const ranked = rankFuzzyPaths('intro', items, 5)
  assert.deepEqual(ranked.map(entry => entry.item.key), ['b', 'a'])
  assert.equal(rankFuzzyPaths('intro', items, 1).length, 1)
})
