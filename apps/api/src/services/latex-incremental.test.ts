import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { config } from '../lib/config.js'
import { ANTIGRAVITY_TEMPORARY_PDF_DIR } from '../lib/data-sync-policy.js'
import { LatexService, type LatexWorkspaceCompileOptions } from './latex.service.js'

// Exercise queueing, snapshots, cache selection, publishing and retry without
// starting Docker or sharing any files with an actual research project.
const fakeDocker = `#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const args = process.argv.slice(2)
const image = readFileSync(new URL('./image-id', import.meta.url), 'utf8')
if (args[0] === 'image') { console.log(image); process.exit(0) }
if (args[0] !== 'run' || !args.includes('--read-only') || args[args.indexOf('--network') + 1] !== 'none') process.exit(4)
const source = args.find(x => x.endsWith(':/workspace:ro')).slice(0, -':/workspace:ro'.length)
if (existsSync(join(source, ${JSON.stringify(ANTIGRAVITY_TEMPORARY_PDF_DIR)}))) process.exit(8)
const out = args.find(x => x.endsWith(':/output:rw')).slice(0, -':/output:rw'.length)
const entry = args.at(-1).slice('/workspace/'.length)
const stem = basename(entry, '.tex')
const sourceText = readFileSync(join(source, entry), 'utf8')
const file = name => join(out, stem + name)
const seed = existsSync(file('.bbl')) ? readFileSync(file('.bbl'), 'utf8') : 'cold'
console.log('seed=' + seed + ' image=' + args[args.indexOf('latexmk') - 1])
if (['.pdf', '.synctex.gz', '.xdv'].some(ext => existsSync(file(ext)))) process.exit(5)
if (sourceText === 'warm-fails' && seed === 'body edit') {
  writeFileSync(file('.pdf'), 'incomplete PDF')
  writeFileSync(file('.bbl'), 'broken seed')
  console.error('stale auxiliary error')
  process.exit(1)
}
if (seed === 'cold' && readdirSync(out).length) process.exit(6)
writeFileSync(file('.bbl'), sourceText)
if (sourceText === 'always-fails') process.exit(1)
for (const ext of ['.fdb_latexmk', '.aux', '.pdf', '.synctex.gz', '.xdv']) writeFileSync(file(ext), sourceText)
`

function nextSecond(completedAt: string) {
  const boundary = (Math.floor(Date.parse(completedAt) / 1000) + 1) * 1000
  return delay(Math.max(0, boundary + 5 - Date.now()))
}

test('LaTeX incrementally builds only compatible snapshots and retries stale auxiliaries cleanly', { timeout: 20_000 }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'yarc-latex-incremental-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = await realpath(temporary)
  const command = join(root, 'docker.mjs')
  const imageFile = join(root, 'image-id')
  const projectsDir = join(root, 'projects')
  const sourceRoot = join(projectsDir, 'a')
  const otherRoot = join(projectsDir, 'b')
  const outputRoot = join(root, 'builds')
  const image = `sha256:${'a'.repeat(64)}`
  const nextImage = `sha256:${'b'.repeat(64)}`
  const tag = 'texlive-fixture:latest'
  await writeFile(command, fakeDocker, { mode: 0o700 })
  await writeFile(imageFile, image)
  const previewCache = join(sourceRoot, ANTIGRAVITY_TEMPORARY_PDF_DIR, 'fixture')
  await mkdir(previewCache, { recursive: true })
  await writeFile(join(previewCache, 'content.md'), 'MCP preview is not document input')
  await mkdir(otherRoot)
  await writeFile(join(sourceRoot, 'chapter.tex'), 'chapter A')
  await writeFile(join(otherRoot, 'chapter.tex'), 'chapter B')
  const settings = {
    dataDir: sourceRoot,
    latexEnabled: true, latexCleanupEnabled: false, latexIncrementalEnabled: true,
    latexDockerCommand: command, latexDockerImage: tag, latexOutputDir: outputRoot,
    latexMaxConcurrent: 1, latexBuildTimeoutMs: 3000,
  }
  const original = { ...config }
  t.after(() => { Object.assign(config, original) })
  Object.assign(config, settings)
  const service = new LatexService()

  const build = async (text: string, overrides: Partial<LatexWorkspaceCompileOptions> = {}) => {
    const options: LatexWorkspaceCompileOptions = {
      projectId: 'project-a', sourceRoot, entryName: 'main.tex', path: 'main.tex', engine: 'xelatex', ...overrides,
    }
    await writeFile(join(options.sourceRoot, options.entryName), text)
    const { id } = await service.startWorkspaceBuild(options)
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const result = await service.getBuild(id, options.projectId)
      if (result.completedAt) {
        const log = await service.getBuildLog(id, options.projectId)
        return { ...result, completedAt: result.completedAt, log: log.log }
      }
      await delay(10)
    }
    assert.fail('test build did not settle')
  }

  const initial = await build('initial')
  assert.equal(initial.status, 'completed', initial.log)
  assert.ok(initial.log.includes(`seed=cold image=${image}`))
  await nextSecond(initial.completedAt)
  const bodyEdit = await build('body edit')
  assert.equal(bodyEdit.status, 'completed', bodyEdit.log)
  assert.ok(bodyEdit.log.includes(`seed=initial image=${image}`))
  assert.notEqual(bodyEdit.id, initial.id)
  const getArtifact = async (id: string, kind: 'pdf' | 'synctex') => readFile((await service.getArtifact(id, kind, 'project-a')).path, 'utf8')
  assert.equal(await getArtifact(initial.id, 'pdf'), 'initial')
  assert.equal(await getArtifact(bodyEdit.id, 'pdf'), 'body edit')
  assert.equal(await getArtifact(bodyEdit.id, 'synctex'), 'body edit')

  await nextSecond(bodyEdit.completedAt)
  const failed = await build('always-fails')
  assert.equal(failed.status, 'failed')
  const retry = await build('warm-fails')
  assert.equal(retry.status, 'completed', retry.log)
  assert.match(retry.log, /retrying with clean output/)
  assert.ok(retry.log.includes(`seed=cold image=${image}`))
  assert.equal(await getArtifact(retry.id, 'pdf'), 'warm-fails')
  assert.equal(await getArtifact(bodyEdit.id, 'pdf'), 'body edit')

  await nextSecond(retry.completedAt)
  const otherProject = await build('project B', { projectId: 'project-b', sourceRoot: otherRoot })
  assert.equal(otherProject.status, 'completed', otherProject.log)
  assert.match(otherProject.log, /seed=cold/)
  const global = await build('global', { projectId: undefined })
  assert.equal(global.status, 'completed', global.log)
  assert.match(global.log, /seed=cold/)
  const resumed = new LatexService()
  const { log: globalLog, ...globalBuild } = global
  assert.deepEqual(await resumed.getBuild(global.id), globalBuild)
  assert.equal((await resumed.getBuildLog(global.id)).log, globalLog)
  const engineChange = await build('engine change', { engine: 'pdflatex' })
  assert.equal(engineChange.status, 'completed', engineChange.log)
  assert.match(engineChange.log, /seed=cold/)

  await rm(join(sourceRoot, 'chapter.tex'))
  const layoutChange = await build('deleted a chapter')
  assert.equal(layoutChange.status, 'completed', layoutChange.log)
  assert.match(layoutChange.log, /seed=cold/)
  await nextSecond(layoutChange.completedAt)
  await writeFile(imageFile, nextImage)
  const retagged = await build('image changed')
  assert.equal(retagged.status, 'completed', retagged.log)
  assert.ok(retagged.log.includes(`seed=cold image=${nextImage}`))

  config.latexIncrementalEnabled = false
  await nextSecond(retagged.completedAt)
  const optedOut = await build('opted out')
  assert.equal(optedOut.status, 'completed', optedOut.log)
  assert.ok(optedOut.log.includes(`seed=cold image=${tag}`))
})
