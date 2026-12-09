import type { ChatFileReferences, CurrentChatResource, ResolvedWorkspaceFileReference } from '@yarc/shared'

// Mirrors apps/api/src/services/global-shared-file.service.ts: these data
// roots are never reachable from a project chat through ../../ references.
const PROTECTED_SHARED_ROOTS = new Set(['papers', 'projects', '.pi', '.project-history'])

/** Whether a data-root-relative path may be referenced as ../../path from a project chat. */
export const isPublicSharedFilePath = (path: string) => {
  const segments = path.replace(/\\/g, '/').split('/')
  if (!segments.length || segments.some(segment => !segment || segment === '.' || segment === '..')) return false
  if (PROTECTED_SHARED_ROOTS.has(segments[0])) return false
  return segments.every(segment => !segment.endsWith('.lock') && (!segment.startsWith('.') || segment === '.env.example'))
}

export type ScopedChatResource =
  | { resource: CurrentChatResource; notice: '' }
  | { resource: null; notice: string }

/**
 * Adapt the resource shown in the main view to the chat's workspace.
 *
 * The chat scope (global or one project) is independent of the visible page,
 * while file paths in a message are resolved relative to the conversation's
 * workspace. A file owned by another workspace must therefore be translated:
 * public global files become ../../ references in a project chat, and files of
 * a research project carry its projectId so the API can rewrite the path for
 * the chat's workspace. Protected global files are rejected.
 *
 * @param resourceProjectId Workspace owning a file resource; null for the global data root.
 * @param chatProjectId Workspace of the active chat; null for global conversations.
 */
export const scopeChatResource = (
  resource: CurrentChatResource,
  resourceProjectId: string | null,
  chatProjectId: string | null,
): ScopedChatResource => {
  if (resource.type === 'paper' || resourceProjectId === chatProjectId) return { resource, notice: '' }
  if (resourceProjectId) return { resource: { ...resource, projectId: resourceProjectId }, notice: '' }
  return isPublicSharedFilePath(resource.path)
    ? { resource: { ...resource, path: `../../${resource.path}` }, notice: '' }
    : { resource: null, notice: '当前文件位于受保护目录，项目对话无法通过 @current 引用' }
}

type FileTarget = { projectId: string | null; path: string }
/** temporaryPaper: the parsed Markdown of a temporary PDF reader, treated like a library paper rather than a workspace file. */
export type VisibleChatResource = { resource: CurrentChatResource; projectId: string | null; temporaryPaper?: boolean }

export async function inspectChatReferences(
  references: ChatFileReferences,
  chatProjectId: string | null,
  visible: VisibleChatResource | null | undefined,
  notice: string | undefined,
  resolve: (path: string, projectId: string | null) => Promise<ResolvedWorkspaceFileReference | null>,
) {
  const scoped = references.current && visible ? scopeChatResource({ ...visible.resource }, visible.projectId, chatProjectId) : null
  const currentResource = scoped?.resource ?? undefined
  if (references.current && !currentResource) throw new Error(scoped?.notice || notice || '当前没有可引用的文件或文献库论文')

  const external = new Map<string, FileTarget & { current: boolean }>()
  const checked = new Map<string, FileTarget>()
  // Papers are not workspace files: an open temporary paper never needs confirmation.
  const paperIdentity = visible?.temporaryPaper && visible.resource.type === 'file'
    ? JSON.stringify([visible.projectId, visible.resource.path])
    : ''
  const check = async (path: string, scope: string | null, current = false) => {
    const key = JSON.stringify([scope, path])
    let target = checked.get(key)
    if (!target) {
      const file = await resolve(path, scope)
      if (!file || (file.scope === 'project' && !file.projectId)) throw new Error(`文件不存在或不可引用：${path}`)
      target = { projectId: file.projectId ?? null, path: file.path }
      checked.set(key, target)
    }
    if (target.projectId !== chatProjectId) {
      const identity = JSON.stringify([target.projectId, target.path])
      if (identity !== paperIdentity && !external.has(identity)) external.set(identity, { ...target, current })
    }
    return target
  }

  if (currentResource?.type === 'file' && visible?.resource.type === 'file') {
    const owner = visible.projectId
    const path = visible.resource.path
    const target = await check(currentResource.path, currentResource.projectId ?? chatProjectId, true)
    if (target.projectId !== owner || target.path !== path) {
      throw new Error('@current 引用目标已变化，请重新选择文件')
    }
  }
  for (const path of references.paths) await check(path, chatProjectId)
  return { currentResource, external: [...external.values()] }
}
