import type { FileNode } from '@yarc/shared'

// Pure helpers for the lazily loaded workspace file tree. Directory nodes have
// `children === undefined` until their listing is fetched.

const META_KEYS = ['name', 'type', 'size', 'modified', 'extension', 'mime', 'editable', 'office', 'legacyOffice', 'readonly'] as const

const sameMeta = (a: FileNode, b: FileNode) => META_KEYS.every(key => a[key] === b[key])

/**
 * Merge a fresh shallow listing into the previous one. Loaded subdirectories
 * keep their children (otherwise expanded folders collapse and reload), and
 * unchanged nodes keep their object identity so the tree does not re-render.
 */
export function mergeWorkspaceTree(fresh: FileNode[], previous: FileNode[]): FileNode[] {
  const previousByPath = new Map(previous.map(node => [node.path, node]))
  let changed = fresh.length !== previous.length
  const merged = fresh.map((node, index) => {
    const old = previousByPath.get(node.path)
    let next = node
    if (old && sameMeta(node, old) && (node.type !== 'directory' || node.children === undefined)) {
      next = old
    } else if (node.type === 'directory' && old?.type === 'directory' && old.children !== undefined && node.children === undefined) {
      next = { ...node, children: old.children }
    }
    if (next !== previous[index]) changed = true
    return next
  })
  return changed ? merged : previous
}

/**
 * Replace the listing of directory `path`, merging with what was loaded.
 * Only the ancestors of `path` are copied; other branches keep their identity.
 */
export function replaceWorkspaceDirectoryChildren(nodes: FileNode[], path: string, children: FileNode[]): FileNode[] {
  let changed = false
  const next = nodes.map(node => {
    let updated = node
    if (node.path === path && node.type === 'directory') {
      const merged = mergeWorkspaceTree(children, node.children ?? [])
      if (merged !== node.children) updated = { ...node, children: merged }
    } else if (node.children?.length && path.startsWith(`${node.path}/`)) {
      const nested = replaceWorkspaceDirectoryChildren(node.children, path, children)
      if (nested !== node.children) updated = { ...node, children: nested }
    }
    if (updated !== node) changed = true
    return updated
  })
  return changed ? next : nodes
}

export function findWorkspaceNode(nodes: FileNode[], path: string): FileNode | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children && path.startsWith(`${node.path}/`)) {
      const child = findWorkspaceNode(node.children, path)
      if (child) return child
    }
  }
  return null
}

export const workspaceParentPath = (path: string) => {
  const parts = path.split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

/**
 * The directory whose listing must be refetched after `changedPath` changed:
 * the path itself when it is a loaded directory, otherwise its nearest loaded
 * ancestor ('' = workspace root). Unloaded folders fetch fresh on expand.
 */
export function workspaceRefreshTarget(nodes: FileNode[], changedPath: string): string {
  const changed = findWorkspaceNode(nodes, changedPath)
  if (changed?.type === 'directory' && changed.children !== undefined) return changedPath
  let candidate = workspaceParentPath(changedPath)
  while (candidate) {
    const node = findWorkspaceNode(nodes, candidate)
    if (node?.type === 'directory' && node.children !== undefined) return candidate
    candidate = workspaceParentPath(candidate)
  }
  return ''
}
