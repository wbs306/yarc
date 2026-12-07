// Source locations reported by a LaTeX build (SyncTeX, diagnostics) and the
// workspace files they refer to.
import type { LatexDiagnostic } from '@yarc/shared'

/** A diagnostic located in a source file, in build-source coordinates. */
export interface LatexSourceDiagnostic {
  file: string
  line: number
  severity: LatexDiagnostic['severity']
  message: string
}

const cleanSegments = (path: string) => path.replace(/\\/g, '/').split('/').filter((segment) => segment && segment !== '.')

/**
 * Workspace path of a build-reported source file, or null when it is invalid.
 * Project builds report Project-relative paths; global Files builds report
 * paths relative to the compiled entry's directory.
 */
export function latexSourceWorkspacePath(file: string, options: { project: boolean; entryPath: string }): string | null {
  const segments = cleanSegments(file)
  if (!segments.length || segments.includes('..')) return null
  if (options.project) return segments.join('/')
  const root = cleanSegments(options.entryPath)
  root.pop()
  return [...root, ...segments].join('/')
}
