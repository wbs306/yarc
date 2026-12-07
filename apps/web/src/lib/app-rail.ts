// Global icon rail: which view is active, and per-panel sidebar widths.

export type RailItemId =
  | 'library'
  | 'notes'
  | 'files'
  | 'projects'
  | 'project-files'
  | 'project-git'
  | 'project-history'
  | 'settings'

export type SidebarMode = 'library' | 'files' | 'settings' | 'ieee' | 'projects'
export type ProjectPanel = 'files' | 'git' | 'history'

export interface RailState {
  routeName: string
  sidebarMode: SidebarMode
  projectPanel: ProjectPanel
  isProjectWorkspace: boolean
  /** A paper reader with its notes panel (not a temporary PDF). */
  readingPaper: boolean
}

/** The rail item whose panel the sidebar is showing. */
export function activeRailItem(state: RailState): RailItemId {
  if (state.readingPaper) return 'notes'
  if (state.isProjectWorkspace) return `project-${state.projectPanel}`
  if (state.routeName === 'projects') return 'projects'
  if (state.sidebarMode === 'files') return 'files'
  if (state.sidebarMode === 'settings') return 'settings'
  if (state.sidebarMode === 'projects') return 'projects'
  return 'library'
}

/** Panels that share a width: the global and the project file trees. */
export function sidebarWidthKey(item: RailItemId): string {
  if (item === 'project-files') return 'files'
  return item
}

export const SIDEBAR_WIDTHS_STORAGE_KEY = 'yarc-sidebar-widths'

export function parseSidebarWidths(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const widths: Record<string, number> = {}
    for (const [key, width] of Object.entries(value as Record<string, unknown>)) {
      if (typeof width === 'number' && Number.isFinite(width) && width > 0) widths[key] = Math.round(width)
    }
    return widths
  } catch {
    return {}
  }
}
