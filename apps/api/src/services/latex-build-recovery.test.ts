import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { prisma } from '@yarc/db'
import type { LatexBuild } from '@yarc/shared'
import { config } from '../lib/config.js'
import { AppError } from '../lib/errors.js'
import { registerLatexBuildRoutes } from '../routes/latex-builds.js'
import { createLatexDiskSnapshot, latexArtifactPaths, latexFileStamp } from './latex-build-record.js'
import { markSettledLatexBuild } from './latex-build-retention.js'
import { LatexService } from './latex.service.js'
import { ProjectLatexService } from './project-latex.service.js'

test('a fresh service recovers the original project preview and routes from one validated disk snapshot', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'yarc-latex-recovery-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = await realpath(temp)
  const outputRoot = join(root, 'builds')
  const projectId = 'owner-project'
  const missingId = 'deleted-project'
  const project = { targetId: 'old-target', targetName: 'Original target', sourceRoot: 'paper' }
  const originalConfig = { ...config }
  t.after(() => { Object.assign(config, originalConfig) })
  Object.assign(config, { latexOutputDir: outputRoot, latexCleanupEnabled: false, latexDockerCommand: join(root, 'must-not-start') })
  const originalDelegate = Object.getOwnPropertyDescriptor(prisma, 'project')
  Object.defineProperty(prisma, 'project', {
    configurable: true,
    value: { findUnique: async ({ where }: { where: { id: string } }) => where.id === projectId
      ? { directoryName: 'renamed-settings', settings: { latex: { targets: [] } } }
      : null },
  })
  t.after(() => {
    if (originalDelegate) Object.defineProperty(prisma, 'project', originalDelegate)
    else Reflect.deleteProperty(prisma, 'project')
  })

  const log = 'main.tex:7: A test warning\n'
  const pdf = '%PDF-fixture'
  const sync = 'fixture map'
  const finishedAt = Date.now() - 10
  async function writeBuild(options: { owner?: string; status?: 'completed' | 'failed' | 'cancelled'; legacy?: boolean } = {}) {
    const id = randomUUID()
    const paths = latexArtifactPaths(join(outputRoot, id), 'main.tex')
    const owner = options.owner ?? projectId
    const status = options.status ?? 'completed'
    const success = status === 'completed'
    const entryPath = join(paths.sourceDir, 'main.tex')
    await mkdir(paths.sourceDir, { recursive: true })
    await writeFile(entryPath, 'original compiled source')
    await writeFile(paths.logPath, status === 'cancelled' ? '' : log)
    if (success) {
      await mkdir(paths.outputDir)
      await writeFile(paths.pdfPath, pdf)
      await writeFile(paths.synctexPath, sync)
    }
    const view: LatexBuild = {
      id, path: 'paper/main.tex', entry: 'main.tex', engine: 'xelatex', status,
      createdAt: new Date(finishedAt - 1000).toISOString(),
      completedAt: new Date(finishedAt).toISOString(),
      exitCode: success ? 0 : status === 'failed' ? 1 : undefined,
      pdfAvailable: success, synctexAvailable: success, diagnostics: [],
    }
    const files = { entry: (await latexFileStamp(entryPath))!, log: (await latexFileStamp(paths.logPath))!,
      pdf: await latexFileStamp(paths.pdfPath), synctex: await latexFileStamp(paths.synctexPath) }
    const snapshot = options.legacy ? undefined : createLatexDiskSnapshot(view, project, files)
    await markSettledLatexBuild(outputRoot, { id, projectId: owner, finishedAt, success, snapshot })
    return { id, paths, view }
  }

  const { id, paths, view } = await writeBuild()
  const compiler = new LatexService() // No process-local build state was populated.
  const projects = new ProjectLatexService(compiler)
  const app = new Hono()
  app.onError((error, c) => {
    if (!(error instanceof AppError)) throw error
    return c.json({ error: { code: error.code, message: error.message } }, error.status === 404 ? 404 : 409)
  })
  registerLatexBuildRoutes(app, '/projects/:projectId/builds', c => projects.scoped(c.req.param('projectId')!))
  registerLatexBuildRoutes(app, '/global/builds', () => compiler)
  const buildUrl = (buildId: string, owner = projectId) => `/projects/${owner}/builds/${buildId}`
  const url = buildUrl(id)

  const status = await app.request(url)
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('Cache-Control'), 'private, no-store')
  const diagnostics = [{ severity: 'warning', file: 'main.tex', line: 7, message: 'A test warning' }]
  assert.deepEqual(await status.json(), { build: { ...view, ...project, projectId, entry: 'paper/main.tex', diagnostics } })
  assert.deepEqual(await (await app.request(`${url}/log`)).json(), { id, log, diagnostics })
  assert.equal((await app.request(`${url}/cancel`, { method: 'POST' })).status, 200)
  assert.equal(await (await app.request(`${url}/artifact/synctex`)).text(), sync)
  const head = await app.request(`${url}/pdf`, { method: 'HEAD' })
  assert.equal(head.headers.get('Content-Length'), String(pdf.length))
  assert.equal(await head.text(), '')
  const part = await app.request(`${url}/pdf`, { headers: { Range: 'bytes=0-3' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('Content-Range'), `bytes 0-3/${pdf.length}`)
  assert.equal(await part.text(), '%PDF')
  assert.equal(await (await app.request(`${url}/pdf`)).text(), pdf)
  assert.equal((await app.request(`${url}/pdf`, { headers: { 'If-None-Match': head.headers.get('ETag')! } })).status, 304)

  for (const bad of [buildUrl(id, 'other-project'), `/global/builds/${id}`, buildUrl('not-a-uuid'),
    buildUrl((await writeBuild({ legacy: true })).id), buildUrl((await writeBuild({ owner: missingId })).id, missingId)]) {
    assert.equal((await app.request(bad)).status, 404, bad)
  }
  const failed = await writeBuild({ status: 'failed' })
  await mkdir(failed.paths.outputDir)
  await writeFile(failed.paths.pdfPath, 'partial output')
  assert.equal((await projects.getBuild(projectId, failed.id)).status, 'failed')
  assert.equal((await projects.getLog(projectId, failed.id)).log, log)
  assert.equal((await app.request(`${buildUrl(failed.id)}/pdf`)).status, 409)
  const cancelled = await writeBuild({ status: 'cancelled' })
  assert.equal((await projects.getBuild(projectId, cancelled.id)).status, 'cancelled')
  assert.equal((await projects.getLog(projectId, cancelled.id)).log, '')

  // A restored query must use the build snapshot and its old source-root
  // mapping, not the registered project's current settings or files.
  const command = join(root, 'synctex-fixture.mjs')
  await writeFile(command, `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
assert.ok(args.includes('synctex'))
assert.ok(args.includes(${JSON.stringify(`${paths.sourceDir}:/workspace:ro`)}))
assert.ok(args.includes(${JSON.stringify(`${paths.outputDir}:/output:ro`)}))
assert.equal(readFileSync(${JSON.stringify(join(paths.sourceDir, 'main.tex'))}, 'utf8'), 'original compiled source')
console.log(args.includes('view') ? 'Page:1\\nx:2\\ny:3' : 'Input:/workspace/main.tex\\nLine:7\\nColumn:1')
`, { mode: 0o700 })
  config.latexDockerCommand = command
  const forward = await projects.querySyncTex(projectId, id, { direction: 'forward', file: 'paper/main.tex', line: 7 })
  assert.equal(forward.direction, 'forward')
  assert.equal(forward.page, 1)
  const backward = await projects.querySyncTex(projectId, id, { direction: 'backward', page: 1, x: 2, y: 3 })
  assert.equal(backward.file, 'paper/main.tex')
  await assert.rejects(projects.querySyncTex(projectId, id, { direction: 'forward', file: 'elsewhere/main.tex' }), { code: 'LATEX_INVALID_SOURCE' })

  const previous = await stat(paths.pdfPath)
  await writeFile(paths.pdfPath, Buffer.alloc(pdf.length, 'x'))
  await utimes(paths.pdfPath, previous.atime, previous.mtime)
  assert.equal((await app.request(url)).status, 404, 'do not restore a modified PDF even with the same size')
  const corrupted = await writeBuild()
  await rm(corrupted.paths.synctexPath)
  await symlink(paths.synctexPath, corrupted.paths.synctexPath)
  assert.equal((await app.request(`${buildUrl(corrupted.id)}/pdf`)).status, 404, 'do not mix PDF and unverified SyncTeX')
})
