import assert from 'node:assert/strict'
import { access, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { seedLatexOutput } from './latex-build-seed.js'

test('seeds regular auxiliary files only and does not mutate the previous output', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'yarc-latex-seed-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const root = await realpath(tmp)
  const from = join(root, 'from')
  const to = join(root, 'to')
  await mkdir(join(from, 'sections'), { recursive: true })
  for (const file of ['main.fdb_latexmk', 'main.fls', 'sections/intro.aux', 'main.bbl', 'main.pdf', 'main.xdv', 'main.synctex.gz', 'build.log']) {
    await writeFile(join(from, file), 'previous build')
  }
  const aux = join(from, 'sections/intro.aux')
  await utimes(aux, 123, 123)

  assert.equal(await seedLatexOutput(from, to, 'main', Date.now() + 1000), true)
  assert.deepEqual((await readdir(to)).sort(), ['main.bbl', 'main.fdb_latexmk', 'main.fls', 'sections'])
  const copy = join(to, 'sections/intro.aux')
  assert.equal((await stat(copy)).mtimeMs, (await stat(aux)).mtimeMs)
  await writeFile(copy, 'new build')
  assert.equal(await readFile(aux, 'utf8'), 'previous build')
  assert.equal(await readFile(join(from, 'main.pdf'), 'utf8'), 'previous build')
})

test('unsafe, changed or missing seed state leaves no partially populated output', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'yarc-latex-invalid-seed-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const root = await realpath(tmp)
  const from = join(root, 'from')
  const to = join(root, 'to')
  const state = join(from, 'main.fdb_latexmk')
  const aux = join(from, 'bad.aux')
  const cutoff = Date.now() + 1000
  await mkdir(from)
  await writeFile(join(from, 'main.bbl'), 'bibliography')
  assert.equal(await seedLatexOutput(from, to, 'main', cutoff), false)
  await writeFile(state, 'dependency state')

  await symlink(state, aux)
  assert.equal(await seedLatexOutput(from, to, 'main', cutoff), false)
  await rm(aux)
  await link(state, aux)
  assert.equal(await seedLatexOutput(from, to, 'main', cutoff), false)
  await rm(aux)
  await utimes(state, cutoff / 1000 + 1, cutoff / 1000 + 1)
  assert.equal(await seedLatexOutput(from, to, 'main', cutoff), false)
  await assert.rejects(access(to), { code: 'ENOENT' })
  assert.deepEqual(await readdir(root), ['from'])
})
