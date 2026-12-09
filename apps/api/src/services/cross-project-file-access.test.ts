import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Synthetic data root: config reads these at import time, so set them before
// loading any module that depends on config. No database or real project data.
const root = await mkdtemp(join(tmpdir(), 'yarc-cross-project-'))
process.env.DATA_DIR = root
delete process.env.FILES_DIR
delete process.env.PROJECTS_DIR
const projectsDir = join(root, 'projects')

const projects = [
  { id: 'project-a', directoryName: 'alpha' },
  { id: 'project-b', directoryName: 'beta' },
]
const { prisma } = await import('@yarc/db')
Object.defineProperty(prisma, 'project', {
  configurable: true,
  value: {
    findUnique: async ({ where }: { where: { id?: string; directoryName?: string } }) =>
      projects.find(project => project.id === where.id || project.directoryName === where.directoryName) || null,
  },
})

const { findProjectForAbsolutePath } = await import('../lib/project-path.js')
const { projectFileService } = await import('./project-file.service.js')
const { liveFileService } = await import('./live-file.service.js')

await mkdir(join(projectsDir, 'alpha'), { recursive: true })
await mkdir(join(projectsDir, 'beta/notes'), { recursive: true })
await mkdir(join(projectsDir, 'beta/.git'), { recursive: true })
await mkdir(join(projectsDir, 'orphan'), { recursive: true })
await writeFile(join(projectsDir, 'beta/notes/plan.md'), 'beta plan\n')
await writeFile(join(projectsDir, 'beta/.git/config'), '[core]\n')
await writeFile(join(projectsDir, 'orphan/plan.md'), 'orphan\n')
await writeFile(join(projectsDir, 'beta/internal.lock'), 'fixture\n')

test.after(() => rm(root, { recursive: true, force: true }))

test('absolute paths map to the registered project that owns them', async () => {
  assert.deepEqual(await findProjectForAbsolutePath(join(projectsDir, 'beta/notes/plan.md')),
    { projectId: 'project-b', relativePath: 'notes/plan.md' })
  assert.equal(await findProjectForAbsolutePath(join(projectsDir, 'orphan/plan.md')), null)
  assert.equal(await findProjectForAbsolutePath(join(projectsDir, 'Beta/plan.md')), null)
  assert.equal(await findProjectForAbsolutePath(join(root, 'notes/plan.md')), null)
  assert.equal(await findProjectForAbsolutePath(projectsDir), null)
})

test('project file references resolve files of other research projects', async () => {
  const expected = { scope: 'project', projectId: 'project-b', path: 'notes/plan.md' }
  assert.deepEqual(await projectFileService.resolveFileReference('project-a', '../beta/notes/plan.md'), expected)
  assert.deepEqual(await projectFileService.resolveFileReference('project-a', join(projectsDir, 'beta/notes/plan.md')), expected)
  assert.equal(await projectFileService.resolveFileReference('project-a', '../beta/.git/config'), null)
  assert.equal(await projectFileService.resolveFileReference('project-a', '../orphan/plan.md'), null)
  assert.equal(await projectFileService.resolveFileReference('project-a', '../beta/missing.md'), null)
  assert.equal(await projectFileService.resolveFileReference('project-a', '../beta/internal.lock'), null)
})

test('agent file access is routed to the owning project and keeps .git protected', async () => {
  const plan = join(projectsDir, 'beta/notes/plan.md')
  assert.equal((await liveFileService.readAgentFile(plan)).toString('utf-8'), 'beta plan\n')
  await liveFileService.accessAgentFile(plan)
  await assert.rejects(liveFileService.readAgentFile(join(projectsDir, 'beta/.git/config')), /\.git/)
})
