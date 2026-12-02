import { lstat } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import type { ProjectLatexBuild, ProjectLatexTarget } from '@yarc/shared'
import { config } from '../lib/config.js'
import { AppError } from '../lib/errors.js'
import { normalizeProjectRelativePath, resolveProjectPath, resolveProjectRoot } from '../lib/project-path.js'
import { projectLiveFileManager } from './project-live-file.service.js'
import { latexService } from './latex.service.js'
import { validateProjectLatexSettings } from '../lib/project-latex-settings.js'
import type { LatexProjectMetadata } from './latex-build-record.js'

// Only Project orchestration lives here. Queue, snapshots, Docker, diagnostics,
// cancellation and SyncTeX all belong to the shared LatexService singleton.
export class ProjectLatexService {
  constructor(private readonly compiler = latexService) {}

  validateTargetSettings(input: { defaultTarget?: unknown; targets?: unknown }) {
    return validateProjectLatexSettings(input)
  }

  async targets(projectId: string) {
    const { project } = await resolveProjectRoot(projectId)
    const latex = ((project.settings || {}) as any).latex || {}
    if (!Array.isArray(latex.targets)) return { defaultTarget: null, targets: [] as ProjectLatexTarget[] }
    return this.validateTargetSettings({ defaultTarget: latex.defaultTarget, targets: latex.targets })
  }

  private async target(projectId: string, targetId: string) {
    const { targets } = await this.targets(projectId)
    const target = targets.find(item => item.id === targetId)
    if (!target) throw new AppError('PROJECT_LATEX_TARGET_NOT_FOUND', 'LaTeX target not found', 404)
    return target
  }

  private async startProjectBuild(input: LatexProjectMetadata & {
    projectId: string
    entry: string
    sourceRootFullPath: string
    entryName: string
    engine: ProjectLatexTarget['engine']
    flushPrefix?: string
  }): Promise<ProjectLatexBuild> {
    await projectLiveFileManager.flushProject(input.projectId, input.flushPrefix)
    const project = { targetId: input.targetId, targetName: input.targetName, sourceRoot: input.sourceRoot }
    const build = await this.compiler.startWorkspaceBuild({
      projectId: input.projectId,
      project,
      path: input.entry,
      sourceRoot: input.sourceRootFullPath,
      entryName: input.entryName,
      engine: input.engine,
    })
    return { ...build, ...project, projectId: input.projectId, entry: input.entry }
  }

  async startBuild(projectId: string, targetId: string): Promise<ProjectLatexBuild> {
    if (!config.latexEnabled) throw new AppError('LATEX_DISABLED', 'LaTeX builds are disabled', 503)
    const target = await this.target(projectId, targetId)
    const sourceRoot = normalizeProjectRelativePath(target.sourceRoot || '.')
    const entry = normalizeProjectRelativePath(target.entry)
    const source = await resolveProjectPath(projectId, sourceRoot)
    const entryResolved = await resolveProjectPath(projectId, entry)
    const relEntry = relative(source.fullPath, entryResolved.fullPath)
    if (!relEntry || relEntry.startsWith('..' + sep) || relEntry === '..' || resolve(source.fullPath, relEntry) !== entryResolved.fullPath) {
      throw new AppError('INVALID_LATEX_ENTRY', 'LaTeX entry must be inside sourceRoot', 400)
    }
    const entryInfo = await lstat(entryResolved.fullPath)
    if (!entryInfo.isFile() || entryInfo.isSymbolicLink()) throw new AppError('INVALID_LATEX_ENTRY', 'LaTeX entry must be a regular file', 400)

    return this.startProjectBuild({
      projectId,
      targetId,
      targetName: target.name,
      entry,
      sourceRoot: sourceRoot || '.',
      sourceRootFullPath: source.fullPath,
      entryName: relEntry,
      engine: target.engine,
      flushPrefix: sourceRoot,
    })
  }

  async startFileBuild(projectId: string, path: string, engine: ProjectLatexTarget['engine'] = 'xelatex'): Promise<ProjectLatexBuild> {
    if (!config.latexEnabled) throw new AppError('LATEX_DISABLED', 'LaTeX builds are disabled', 503)
    if (!['pdflatex', 'xelatex', 'lualatex'].includes(engine)) throw new AppError('LATEX_INVALID_ENGINE', 'Unsupported LaTeX engine', 400)
    const entry = normalizeProjectRelativePath(path)
    if (!entry || !/\.tex$/i.test(entry)) throw new AppError('INVALID_LATEX_ENTRY', 'Only .tex files can be compiled', 400)
    const { root } = await resolveProjectRoot(projectId)
    const entryResolved = await resolveProjectPath(projectId, entry)
    const entryInfo = await lstat(entryResolved.fullPath)
    if (!entryInfo.isFile() || entryInfo.isSymbolicLink()) throw new AppError('INVALID_LATEX_ENTRY', 'LaTeX entry must be a regular file', 400)

    return this.startProjectBuild({
      projectId,
      targetId: `file:${entry}`,
      targetName: entry,
      entry,
      sourceRoot: '.',
      sourceRootFullPath: root,
      entryName: entry,
      engine,
    })
  }

  getBuild(projectId: string, buildId: string) {
    return this.compiler.getProjectBuild(buildId, projectId)
  }

  getLog(projectId: string, buildId: string) {
    return this.compiler.getBuildLog(buildId, projectId)
  }

  async cancelBuild(projectId: string, buildId: string) {
    await this.compiler.cancelBuild(buildId, projectId)
    return this.getBuild(projectId, buildId)
  }

  disposeProject(projectId: string) {
    return this.compiler.disposeProjectBuilds(projectId)
  }

  getArtifact(projectId: string, buildId: string, kind: 'pdf' | 'synctex') {
    return this.compiler.getArtifact(buildId, kind, projectId)
  }

  async querySyncTex(projectId: string, buildId: string, query: Parameters<typeof latexService.querySyncTex>[1]) {
    const build = await this.getBuild(projectId, buildId)
    const prefix = build.sourceRoot === '.' ? '' : build.sourceRoot + '/'
    let file: string | undefined
    if (query.direction === 'forward') {
      const projectPath = normalizeProjectRelativePath(query.file || build.entry)
      if (prefix && !projectPath.startsWith(prefix)) throw new AppError('LATEX_INVALID_SOURCE', 'SyncTeX source is outside target sourceRoot', 400)
      file = projectPath.slice(prefix.length)
    }
    const result = await this.compiler.querySyncTex(buildId, { ...query, file }, projectId)
    // SyncTeX works in snapshot-relative paths; the editor works in Project paths.
    if (result.file) return { ...result, file: prefix + normalizeProjectRelativePath(result.file) }
    return result
  }

  scoped(projectId: string) {
    return {
      getBuild: (id: string) => this.getBuild(projectId, id),
      getBuildLog: (id: string) => this.getLog(projectId, id),
      cancelBuild: (id: string) => this.cancelBuild(projectId, id),
      getArtifact: (id: string, kind: 'pdf' | 'synctex') => this.getArtifact(projectId, id, kind),
      querySyncTex: (id: string, query: Parameters<typeof latexService.querySyncTex>[1]) => this.querySyncTex(projectId, id, query),
    }
  }
}

export const projectLatexService = new ProjectLatexService()
