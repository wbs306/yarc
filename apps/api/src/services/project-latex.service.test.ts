import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { LatexBuild } from '@yarc/shared'
import type { LatexWorkspaceCompileOptions } from './latex.service.js'

const sandbox = await mkdtemp(join(tmpdir(), 'yarc-project-latex-'))
test.after(() => rm(sandbox, { recursive: true, force: true }))
const root = await realpath(sandbox)
process.env.DATA_DIR = root
process.env.PROJECTS_DIR = join(root, 'projects')
process.env.LATEX_ENABLED = 'true'

const projectId = 'project-a'
const projectRoot = join(root, 'projects', 'alpha')
const entry = 'paper/main.tex'
await mkdir(join(projectRoot, 'paper'), { recursive: true })
const target = { id: 'paper-main', name: 'Paper', entry, sourceRoot: 'paper', engine: 'xelatex' } as const

const { prisma } = await import('@yarc/db')
Object.defineProperty(prisma, 'project', {
  configurable: true,
  value: {
    findUnique: async ({ where }: { where: { id: string } }) => where.id === projectId
      ? { id: projectId, directoryName: 'alpha', settings: { latex: { defaultTarget: target.id, targets: [target] } } }
      : null,
  },
})
const { AppError } = await import('../lib/errors.js')
const { latexService } = await import('./latex.service.js')
const { projectGitService } = await import('./project-git.service.js')
const { projectHistoryService } = await import('./project-history.service.js')
const { ProjectLatexService } = await import('./project-latex.service.js')
const { projectLiveFileManager } = await import('./project-live-file.service.js')

for (const mode of ['target', 'file'] as const) {
  test(`project LaTeX ${mode} builds wait for live edits but do not create history checkpoints`, async t => {
    const entryPath = join(projectRoot, entry)
    await writeFile(entryPath, 'before flush')
    const flush = t.mock.method(projectLiveFileManager, 'flushProject', async () => {
      await writeFile(entryPath, 'after flush')
      return []
    })
    const flushPending = t.mock.method(projectHistoryService, 'flushPending', () => { throw new Error('Unexpected history flush') })
    const checkpoint = t.mock.method(projectHistoryService, 'checkpoint', () => { throw new Error('Unexpected history checkpoint') })
    const gitStatus = t.mock.method(projectGitService, 'status', async () => { throw new Error('Unexpected Git status') })
    const build: LatexBuild = {
      id: 'build-1', path: entry, entry: mode === 'target' ? 'main.tex' : entry,
      status: 'queued', engine: mode === 'target' ? target.engine : 'pdflatex', createdAt: new Date().toISOString(),
      pdfAvailable: false, synctexAvailable: false, diagnostics: [],
    }
    const enqueue = t.mock.method(latexService, 'startWorkspaceBuild', async (options: LatexWorkspaceCompileOptions) => {
      assert.equal(await readFile(join(options.sourceRoot, options.entryName), 'utf8'), 'after flush')
      return build
    })
    const service = new ProjectLatexService()
    const result = mode === 'target' ? await service.startBuild(projectId, target.id) : await service.startFileBuild(projectId, entry, 'pdflatex')
    assert.deepEqual(flush.mock.calls.map(call => call.arguments), [[projectId, mode === 'target' ? 'paper' : undefined]])
    assert.equal(flushPending.mock.callCount(), 0)
    assert.equal(checkpoint.mock.callCount(), 0)
    assert.equal(gitStatus.mock.callCount(), 0)
    assert.equal(enqueue.mock.callCount(), 1)
    const { projectId: owner, path, sourceRoot, entryName, engine, project } = enqueue.mock.calls[0].arguments[0]
    assert.deepEqual({ owner, path, sourceRoot, entryName, engine, project }, {
      owner: projectId, path: entry, sourceRoot: mode === 'target' ? join(projectRoot, 'paper') : projectRoot,
      entryName: build.entry, engine: build.engine,
      project: { targetId: result.targetId, targetName: result.targetName, sourceRoot: result.sourceRoot },
    })
    assert.equal(result.projectId, projectId)
    assert.equal(result.targetId, mode === 'target' ? target.id : `file:${entry}`)
    assert.equal(result.sourceRoot, mode === 'target' ? 'paper' : '.')
    assert.equal(Object.hasOwn(result, 'checkpointId'), false)
    await assert.rejects(service.getBuild('project-b', build.id), { code: 'NOT_FOUND' })
  })
}

test('project LaTeX does not enqueue a build when live edits cannot be flushed', async t => {
  await writeFile(join(projectRoot, entry), 'source')
  t.mock.method(projectLiveFileManager, 'flushProject', async () => {
    throw new AppError('PROJECT_FILE_CONFLICT', 'Live file conflict', 409)
  })
  const enqueue = t.mock.method(latexService, 'startWorkspaceBuild', () => { throw new Error('Unexpected build') })

  await assert.rejects(new ProjectLatexService().startBuild(projectId, target.id), { code: 'PROJECT_FILE_CONFLICT' })
  assert.equal(enqueue.mock.callCount(), 0)
})
