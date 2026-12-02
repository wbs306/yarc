import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { LatexBuild, ProjectLatexBuild } from '@yarc/shared'
import type { SettledLatexBuild } from './latex-build-retention.js'

export type LatexProjectMetadata = Pick<ProjectLatexBuild, 'targetId' | 'targetName' | 'sourceRoot'>

const relativePath = z.string().min(1).max(4096).refine(value => !/[\\:\x00-\x1f]/.test(value)
  && value.split('/').every(part => part && !['.', '..', '.git'].includes(part)))
const stamp = z.object({ size: z.number().int().nonnegative(), mtimeMs: z.number().finite(), ctimeMs: z.number().finite() })
type Stamp = z.infer<typeof stamp>
const diskSnapshot = z.object({
  version: z.literal(1),
  build: z.object({
    path: relativePath,
    entry: relativePath.refine(value => /\.tex$/i.test(value)),
    engine: z.enum(['pdflatex', 'xelatex', 'lualatex']),
    status: z.enum(['completed', 'failed', 'cancelled']),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().nullable().optional(),
    error: z.string().max(4096).optional(),
  }),
  project: z.object({
    targetId: z.string().min(1).max(4101),
    targetName: z.string().min(1).max(4096),
    sourceRoot: z.union([z.literal('.'), relativePath]),
  }).optional(),
  files: z.object({ entry: stamp, log: stamp, pdf: stamp.nullable(), synctex: stamp.nullable() }),
})

export const latexArtifactPaths = (jobDir: string, entry: string) => {
  const stem = basename(entry).replace(/\.tex$/i, '')
  const outputDir = join(jobDir, 'out')
  return {
    sourceDir: join(jobDir, 'source'), outputDir,
    pdfPath: join(outputDir, `${stem}.pdf`),
    synctexPath: join(outputDir, `${stem}.synctex.gz`),
    // The runner cannot write this server-owned log; /output is its only mount
    // with write access. Do not trust paths inside the log or the manifest.
    logPath: join(jobDir, '.yarc-build.log'),
  }
}

const fileStamp = (info: { size: number; mtimeMs: number; ctimeMs: number; nlink: number; isFile(): boolean }): Stamp | null =>
  info.isFile() && info.nlink === 1 ? { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } : null

export async function latexFileStamp(path: string): Promise<Stamp | null> {
  try { return fileStamp(await lstat(path)) }
  catch { return null }
}

const matches = (actual: Stamp | null, expected: Stamp | null) => !expected
  ? actual === null
  : actual?.size === expected.size && actual.mtimeMs === expected.mtimeMs && actual.ctimeMs === expected.ctimeMs

export function createLatexDiskSnapshot(build: LatexBuild, project: LatexProjectMetadata | undefined, files: z.infer<typeof diskSnapshot>['files']) {
  const { path, entry, engine, status, createdAt, startedAt, durationMs, exitCode, error } = build
  return diskSnapshot.parse({ version: 1, build: { path, entry, engine, status, createdAt, startedAt, durationMs, exitCode, error }, project, files })
}

export async function restoreLatexDiskSnapshot(jobDir: string, marker: SettledLatexBuild, maxLogBytes: number) {
  const parsed = diskSnapshot.safeParse(marker.snapshot)
  if (!parsed.success) return null
  const { build, project, files } = parsed.data
  const expectedPath = project?.sourceRoot && project.sourceRoot !== '.' ? `${project.sourceRoot}/${build.entry}` : build.entry
  if ((marker.projectId !== null) !== !!project
    || (project ? build.path !== expectedPath : basename(build.path) !== build.entry)
    || (build.status === 'completed') !== marker.success
    || (marker.success ? !files.pdf || build.exitCode !== 0 : !!(files.pdf || files.synctex))
    || Date.parse(build.createdAt) > marker.finishedAt
    || (build.startedAt && (Date.parse(build.startedAt) > marker.finishedAt || Date.parse(build.startedAt) < Date.parse(build.createdAt)))
    || files.log.size > maxLogBytes) return null

  const paths = latexArtifactPaths(jobDir, build.entry)
  try {
    const entryPath = join(paths.sourceDir, build.entry)
    if (await realpath(entryPath) !== entryPath || !matches(await latexFileStamp(entryPath), files.entry)) return null
    if (marker.success && (await realpath(paths.outputDir) !== paths.outputDir
      || !matches(await latexFileStamp(paths.pdfPath), files.pdf)
      || !matches(await latexFileStamp(paths.synctexPath), files.synctex))) return null
    const log = await open(paths.logPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!matches(fileStamp(await log.stat()), files.log)) return null
      const buf = Buffer.alloc(files.log.size)
      for (let offset = 0; offset < buf.length;) {
        const { bytesRead } = await log.read(buf, offset, buf.length - offset, offset)
        if (!bytesRead) return null
        offset += bytesRead
      }
      if (!matches(fileStamp(await log.stat()), files.log)) return null
      return {
        ...build, ...paths, project, id: marker.id, projectId: marker.projectId ?? undefined,
        completedAt: new Date(marker.finishedAt).toISOString(),
        pdfAvailable: !!files.pdf, synctexAvailable: !!files.synctex, logText: buf.toString('utf8'),
      }
    } finally { await log.close() }
  } catch { return null }
}
