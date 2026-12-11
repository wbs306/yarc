<script setup lang="ts">
import { defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { usePaperStore, type Paper } from '@/stores/paper'
import { useChatStore } from '@/stores/chat'
import { useNoteStore, type Note } from '@/stores/note'
import { useThemeStore } from '@/stores/theme'
import { useApi, useTemporaryPdfUrl } from '@/composables/useApi'
import { requestJson } from '@/lib/api-request'
import { lastParseError, processingBadgeFor, type PaperProcessingBadge } from '@/lib/paper-job-status'
import { useLiveFiles, type LiveFileClient } from '@/composables/useLiveFiles'
import { useLatexProjectIndex } from '@/composables/useLatexProjectIndex'
import { getOfflineWorkspaceTree, putOfflineWorkspaceTree } from '@/lib/offline-workspace-cache'
import { normalizeFileReferencePath } from '@/lib/workspace-file-reference'
import type { VisibleChatResource } from '@/lib/chat-scope'
import { retainPdfReader, missingTemporaryReaderMessage, type CachedPdfReader } from '@/lib/pdf-reader-cache'
import { LATEX_PREVIEW_STORAGE_KEY, parseLatexPreviewSessions, rememberLatexPreviewSession, serializeLatexPreviewSessions, type LatexPreviewSession } from '@/lib/latex-preview-session'
import LatexPreviewSurface from '@/components/files/LatexPreviewSurface.vue'
import {
  WORKSPACE_RECENT_FILES_KEY,
  WORKSPACE_RECENT_FILES_LIMIT,
  parseRecentWorkspaceFiles,
  rememberWorkspaceFile,
  removeRecentWorkspaceFiles,
  workspaceFileKey,
  type WorkspaceRecentFile,
} from '@/lib/workspace-recent-files'
import {
  LIBRARY_TAB_KEY,
  fileTabHints,
  fileTabKey,
  paperTabKey,
  parseFileTabKey,
  parseTabOrder,
  pickTabAfterClose,
  projectBadge,
  rememberActiveTab,
  stableTabOrder,
  type WorkbenchTab,
} from '@/lib/workbench-tabs'
import { confirm, confirmChoice } from '@/composables/useConfirm'
import { forgetEditorDocuments } from '@/lib/editor-state-cache'
import { findWorkspaceNode, mergeWorkspaceTree, replaceWorkspaceDirectoryChildren, workspaceParentPath, workspaceRefreshTarget } from '@/lib/workspace-tree'
import { clampSplitRatio, parseStoredSplitRatio, splitRatioFromPointer, splitRatioFromSizes } from '@/lib/split-layout'
import { PROSE_MAX_LINE_WIDTH_RANGE, stepProseMaxLineWidth } from '@/lib/prose-line-width'
import { latexSourceWorkspacePath, type LatexSourceDiagnostic } from '@/lib/latex-source-path'
import type { EditorDiagnosticSet } from '@/lib/editor-diagnostics'
import { activeRailItem, parseSidebarWidths, sidebarWidthKey, SIDEBAR_WIDTHS_STORAGE_KEY, type RailItemId } from '@/lib/app-rail'
import { chatContextFor, effectiveChatForm, type ChatContext, type ChatForm } from '@/lib/chat-form'
import { animateLayout } from '@/lib/view-transition'
import { usePrefsStore } from '@/stores/prefs'
import { useProjectsStore } from '@/stores/projects'
import type {
  CurrentChatResource,
  FileNode,
  IeeeJournalBrowserPreferences,
  LatexEngine,
  ProjectHistoryCheckpoint,
  ProjectHistoryRevision,
  ReparseAction,
  ReparsePaperInfo,
} from '@yarc/shared'

import FileTree from '@/components/files/FileTree.vue'
import QuickOpen, { type QuickOpenItem, type QuickOpenMode } from '@/components/files/QuickOpen.vue'
import FileFilter from '@/components/files/FileFilter.vue'
import TopSearchBar from '@/components/search/TopSearchBar.vue'
import JournalRankingBadge from '@/components/rankings/JournalRankingBadge.vue'
import Modal from '@/components/ui/Modal.vue'
import VirtualList from '@/components/ui/VirtualList.vue'
import Select from '@/components/ui/Select.vue'
import SortControl, { type SortOption } from '@/components/ui/SortControl.vue'
import ProjectNavigation from '@/components/projects/ProjectNavigation.vue'
import WorkbenchTabs from '@/components/layout/WorkbenchTabs.vue'
import AppRail, { type AppRailItem } from '@/components/layout/AppRail.vue'
import ToolIcon from '@/components/ui/ToolIcon.vue'

const ChatPanel = defineAsyncComponent(() => import('@/components/chat/ChatPanel.vue'))
const MarkdownContent = defineAsyncComponent(() => import('@/components/markdown/MarkdownContent.vue'))
const UploadDialog = defineAsyncComponent(() => import('@/components/papers/UploadDialog.vue'))
const SaveToCategoryDialog = defineAsyncComponent(() => import('@/components/search/SaveToCategoryDialog.vue'))
const ImportToLibraryDialog = defineAsyncComponent(() => import('@/components/search/ImportToLibraryDialog.vue'))
const ProjectWorkspaceTools = defineAsyncComponent(() => import('@/components/projects/ProjectWorkspaceTools.vue'))
const HistoryCompareEditor = defineAsyncComponent(() => import('@/components/projects/HistoryCompareEditor.vue'))
const PdfViewer = defineAsyncComponent(() => import('@/components/pdf/PdfViewer.vue'))
const CodeEditor = defineAsyncComponent(() => import('@/components/files/CodeEditor.vue'))
const HtmlPreview = defineAsyncComponent(() => import('@/components/files/HtmlPreview.vue'))
const LatexBuildPanel = defineAsyncComponent(() => import('@/components/files/LatexBuildPanel.vue'))
const OfficePreview = defineAsyncComponent(() => import('@/components/files/OfficePreview.vue'))
const SettingsContent = defineAsyncComponent(() => import('@/components/settings/SettingsContent.vue'))
const IeeeJournalBrowser = defineAsyncComponent(() => import('@/components/ieee/IeeeJournalBrowser.vue'))
const ProjectsPage = defineAsyncComponent(() => import('@/pages/ProjectsPage.vue'))
const ProjectSettingsPage = defineAsyncComponent(() => import('@/pages/ProjectSettingsPage.vue'))

const route = useRoute()
const router = useRouter()
const api = useApi()
const liveFiles = useLiveFiles()
const paperStore = usePaperStore()
const chatStore = useChatStore()
const noteStore = useNoteStore()
const theme = useThemeStore()
const prefs = usePrefsStore()
const projectsStore = useProjectsStore()

const sidebarOpen = ref(true)
// chatOpen / chatForm are defined with the rail (they depend on the view).
const mobileSidebar = ref(false)
const mobileChat = ref(false)
const showUpload = ref(false)
// Library header shrinks to a compact bar once the paper list is scrolled.
const libraryScrolled = ref(false)
const onLibraryScroll = (e: Event) => { libraryScrolled.value = (e.target as HTMLElement).scrollTop > 12 }
const pdfViewer = ref<Record<string, any>>({})
const showConfirm = (message: string, danger = false): Promise<boolean> =>
  confirm({ message, danger, confirmText: danger ? '删除' : '确认', icon: danger ? 'trash' : 'alert' })

const isMobile = ref(window.innerWidth < 768)
const PANEL_MAX_VIEWPORT_RATIO = 0.4
const SIDEBAR_MIN_WIDTH = 240
// Mounted PDF readers and LaTeX build previews are heavy; keep fewer of them
// alive than there are file tabs.
const WORKSPACE_PREVIEW_RETAIN_LIMIT = 8
const CHAT_MIN_WIDTH = 300
const getPanelMaxWidth = (minWidth: number) => Math.max(minWidth, Math.floor(window.innerWidth * PANEL_MAX_VIEWPORT_RATIO))
const clampPanelWidth = (width: number, minWidth: number) => Math.min(getPanelMaxWidth(minWidth), Math.max(minWidth, width))
const sidebarWidth = ref(300)
const chatWidth = ref(380)

type PersistedLibraryView =
  | { kind: 'category'; id: string | null }
  | { kind: 'search_category'; id: string }
  | { kind: 'ieee_journal'; id: string }

const LIBRARY_VIEW_STORAGE_KEY = 'yarc_library_view'

const readPersistedLibraryView = (): PersistedLibraryView | null => {
  try {
    const value = JSON.parse(localStorage.getItem(LIBRARY_VIEW_STORAGE_KEY) || 'null') as unknown
    if (!value || typeof value !== 'object') return null
    const view = value as { kind?: unknown; id?: unknown }
    if (view.kind === 'category' && (typeof view.id === 'string' || view.id === null)) return { kind: view.kind, id: view.id }
    if ((view.kind === 'search_category' || view.kind === 'ieee_journal') && typeof view.id === 'string' && view.id) {
      return { kind: view.kind, id: view.id }
    }
  } catch { /* Ignore malformed stale localStorage. */ }
  return null
}

const persistLibraryView = (view: PersistedLibraryView) => {
  localStorage.setItem(LIBRARY_VIEW_STORAGE_KEY, JSON.stringify(view))
}

const query = ref('')
const initialLibraryView = readPersistedLibraryView()
const selectedCategory = ref<string | null>(initialLibraryView
  ? (initialLibraryView.kind === 'category' ? initialLibraryView.id : null)
  : localStorage.getItem('yarc_category') || null)
// Route takes precedence over localStorage for sidebar mode
const getInitialSidebarMode = (): 'library' | 'files' | 'settings' | 'ieee' | 'projects' => {
  if (route.name === 'project-workspace' || route.name === 'project-settings') return 'files'
  if (route.name === 'projects') return 'projects'
  if (route.name === 'files') return 'files'
  if (route.name === 'settings') return 'settings'
  return readPersistedLibraryView()?.kind === 'ieee_journal' ? 'ieee' : 'library'
}
const sidebarMode = ref<'library' | 'files' | 'settings' | 'ieee' | 'projects'>(getInitialSidebarMode())
// Mount hidden workspaces only after their first visit, then retain form state.
const settingsVisited = ref(false)
const ieeeVisited = ref(false)
const filesVisited = ref(false)
watch(sidebarMode, (mode) => {
  if (mode === 'settings') settingsVisited.value = true
  if (mode === 'ieee') ieeeVisited.value = true
  if (mode === 'files') filesVisited.value = true
}, { immediate: true })
const isProjectMode = computed(() => route.name === 'projects' || route.name === 'project-workspace' || route.name === 'project-settings')
const projectResource = ref<CurrentChatResource | null>(null)
const projectPanel = ref<'files' | 'git' | 'history'>('files')
const isProjectWorkspace = computed(() => (route.name === 'project-workspace' || route.name === 'project-settings') && typeof route.params.id === 'string')
const projectWorkspaceId = computed(() => isProjectWorkspace.value ? String(route.params.id) : '')
const workspaceFileStorageKey = computed(() => projectWorkspaceId.value
  ? `yarc_workspace_file:project:${projectWorkspaceId.value}`
  : 'yarc_workspace_file')
const conversationProjectIdForRoute = (name: unknown, id?: string) =>
  (name === 'project-workspace' || name === 'project-settings') && id ? id : null
const projectDirectoryLabel = computed(() => projectsStore.currentProject?.directoryName || 'project')
type ProjectHistoryCompareRequest =
  | { kind: 'revision'; revision: ProjectHistoryRevision & { checkpoint?: ProjectHistoryCheckpoint } }
  | { kind: 'checkpoint'; checkpoint: ProjectHistoryCheckpoint }
type ProjectHistoryCompareFile = {
  path: string
  revisionId: string
  sourceLabel: string
  sourceContent: string | null
  currentContent: string | null
}
type ProjectHistoryCompareState = {
  kind: ProjectHistoryCompareRequest['kind']
  title: string
  files: ProjectHistoryCompareFile[]
}
const projectHistoryCompare = ref<ProjectHistoryCompareState | null>(null)
const projectHistoryCompareExpanded = ref<Set<string>>(new Set())
let projectHistoryCompareRequestId = 0
const projectHistoryCompareLoading = ref(false)
const projectHistoryCompareError = ref('')
const settingsSection = ref('general')

const ieeeJournalPreferences = ref<IeeeJournalBrowserPreferences>({ journals: [], defaultRankingKeywords: '' })
const selectedIeeeJournalId = ref('')
const ieeeJournalLoading = ref(false)
const ieeeJournalError = ref('')
const showIeeeJournalDialog = ref(false)
const savingIeeeJournal = ref(false)
const newIeeeJournal = ref({ displayName: '', publicationTitle: '', publicationNumber: '' })
const showEditIeeeJournalDialog = ref(false)
const editingIeeeJournalId = ref('')
const editingIeeeJournal = ref({ displayName: '', publicationTitle: '', publicationNumber: '' })
const ieeeJournalContextMenu = ref<{ visible: boolean; x: number; y: number; id: string; displayName: string }>({ visible: false, x: 0, y: 0, id: '', displayName: '' })

// Multi-select mode for papers
const selectionMode = ref(false)
const selectedPaperIds = ref<Set<string>>(new Set())
const showMoveDialog = ref(false)
const moveTargetCategory = ref('')

const toggleSelectionMode = () => {
  selectionMode.value = !selectionMode.value
  if (!selectionMode.value) {
    selectedPaperIds.value.clear()
  }
}
const togglePaperSelection = (paperId: string) => {
  if (selectedPaperIds.value.has(paperId)) {
    selectedPaperIds.value.delete(paperId)
  } else {
    selectedPaperIds.value.add(paperId)
  }
}
const selectAllPapers = () => {
  filteredPapers.value.forEach(p => selectedPaperIds.value.add(p.id))
}
const clearSelection = () => {
  selectedPaperIds.value.clear()
}
const isAllSelected = computed(() => {
  return filteredPapers.value.length > 0 &&
         filteredPapers.value.every(p => selectedPaperIds.value.has(p.id))
})

// Flatten categories for dropdown
const flattenedCategories = computed(() => {
  const result: Array<{ value: string; label: string; level: number }> = []
  const traverse = (cats: CategoryNode[], level = 0) => {
    for (const cat of cats) {
      const indent = level > 0 ? '　'.repeat(level) + '└ ' : ''
      result.push({ value: cat.id, label: `${indent}${cat.name}`, level })
      if (cat.children?.length) {
        traverse(cat.children, level + 1)
      }
    }
  }
  traverse(treeCategories.value)
  return result
})

type MarkdownViewMode = 'edit' | 'preview' | 'split' | 'live'

type MarkdownScrollPane = 'editor' | 'preview'

interface MarkdownPreviewSourceAnchor {
  element: HTMLElement
  startLine: number
  endLine: number
  top: number
  height: number
}

interface WorkspaceFileTab {
  file: FileNode
  content: string
  savedContent: string
  language: string
  modified: string
  markdownViewMode: MarkdownViewMode
  markdownScrollLine: number
  markdownSplitRatio: number
  markdownSplitEditorOnLeft: boolean
  htmlPreviewOpen: boolean
  lastAccessedAt: number
}

const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx'])
const LEGACY_OFFICE_EXTENSIONS = new Set(['.doc', '.xls', '.ppt'])
const isOfficeFile = (node?: FileNode | null) => node?.type === 'file' && (!!node.office || OFFICE_EXTENSIONS.has(node.extension || ''))
const isLegacyOfficeFile = (node?: FileNode | null) => node?.type === 'file' && (!!node.legacyOffice || LEGACY_OFFICE_EXTENSIONS.has(node.extension || ''))
const isWorkspaceFile = (node?: FileNode | null): node is FileNode => node?.type === 'file'

const loadRecentWorkspaceFiles = (): WorkspaceRecentFile[] => {
  try {
    return parseRecentWorkspaceFiles(localStorage.getItem(WORKSPACE_RECENT_FILES_KEY))
  } catch {
    return []
  }
}

const workspaceFiles = ref<FileNode[]>([])
const workspaceFilesLoaded = ref(false)
const workspaceDirectoryLoading = ref<Set<string>>(new Set())
const workspaceDirectoryLoads = new Map<string, Promise<boolean>>()
let workspaceFilesRefreshTimer: number | null = null
const workspaceFilesRefreshPaths = new Set<string>()
let workspaceFilesRefreshAll = false
let workspaceFilesStale = false
let workspaceLoadGeneration = 0
let workspaceFilesRequestController: AbortController | null = null
const selectedWorkspaceFile = ref<FileNode | null>(null)
const recentWorkspaceFiles = ref<WorkspaceRecentFile[]>(loadRecentWorkspaceFiles())
const currentWorkspaceProjectId = computed(() => projectWorkspaceId.value || null)
const isCurrentWorkspaceFile = (file: WorkspaceRecentFile) => file.projectId === currentWorkspaceProjectId.value
const currentScopeRecentFiles = computed(() => recentWorkspaceFiles.value.filter(isCurrentWorkspaceFile))
const workspaceFileProjectName = (file: WorkspaceRecentFile) => {
  if (!file.projectId) return '通用文件'
  return (projectsStore.currentProject?.id === file.projectId ? projectsStore.currentProject.name : null)
    || projectsStore.projects.find(project => project.id === file.projectId)?.name
    || file.projectName || '科研项目'
}
const asWorkspaceRecentFile = (file: FileNode): WorkspaceRecentFile => {
  const entry = { ...file, projectId: currentWorkspaceProjectId.value, projectName: null }
  return { ...entry, projectName: entry.projectId ? workspaceFileProjectName(entry) : null }
}
const openWorkspaceTabs = ref<WorkspaceFileTab[]>([])
const filesLoading = ref(false)
const workspaceFilesLoadingTokens = new Set<symbol>()
const beginWorkspaceFilesLoading = () => {
  const token = Symbol('workspace-files-loading')
  workspaceFilesLoadingTokens.add(token)
  filesLoading.value = true
  return token
}
const finishWorkspaceFilesLoading = (token: symbol) => {
  workspaceFilesLoadingTokens.delete(token)
  filesLoading.value = workspaceFilesLoadingTokens.size > 0
}
const resetWorkspaceFilesLoading = () => {
  workspaceFilesLoadingTokens.clear()
  filesLoading.value = false
}
const filesError = ref('')
const workspaceTreeFromCache = ref(false)
const workspaceContent = ref('')
const workspaceSavedContent = ref('')
const workspaceLanguage = ref('plaintext')
const workspaceModified = ref('')
const currentLiveClient = shallowRef<LiveFileClient | null>(null)
const workspaceContentLoading = ref(false)
const workspaceSaving = ref(false)
const workspaceUploading = ref(false)
const workspaceOpeningSystem = ref(false)
const workspaceUploadInput = ref<HTMLInputElement | null>(null)
const workspaceUploadTargetPath = ref('')
const selectedWorkspacePath = computed(() => selectedWorkspaceFile.value?.path || '')
const workspaceDirty = computed(() => {
  const live = currentLiveClient.value
  if (live && selectedWorkspacePath.value === live.path) return live.dirty.value || live.saving.value || live.conflict.value
  return workspaceContent.value !== workspaceSavedContent.value
})
const workspaceCanEdit = computed(() => selectedWorkspaceFile.value?.type === 'file'
  && selectedWorkspaceFile.value.editable
  && !selectedWorkspaceFile.value.readonly
  && !!currentLiveClient.value
  && !currentLiveClient.value.offline.value)
const workspaceIsOfflineCopy = computed(() => !!currentLiveClient.value?.offline.value)
// A live (Y.Text) editor reads its document from the binding. Keeping the page
// template independent of the per-keystroke content means typing re-renders
// only the editor, not this whole page.
const workspaceEditorValue = computed(() => (currentLiveClient.value ? '' : workspaceContent.value))
const workspaceEditorDocKey = computed(() => fileTabKey({ projectId: currentWorkspaceProjectId.value, path: selectedWorkspacePath.value }))
// One glanceable save state for the status bar.
const workspaceSaveState = computed<{ tone: 'ok' | 'pending' | 'busy' | 'warn' | 'muted'; label: string; title: string }>(() => {
  const live = currentLiveClient.value
  if (workspaceContentLoading.value) return { tone: 'busy', label: '打开中', title: '正在连接实时文件' }
  if (!live) return { tone: 'muted', label: '只读', title: '当前文件不可编辑' }
  if (live.conflict.value) return { tone: 'warn', label: '有冲突', title: live.error.value || '文件存在外部修改或未同步草稿' }
  if (live.offline.value) return { tone: 'muted', label: '离线副本', title: '离线期间仅可阅读，恢复连接后自动刷新' }
  if (selectedWorkspaceFile.value?.readonly) return { tone: 'muted', label: '只读', title: '受保护的文件不可编辑' }
  if (live.saving.value || workspaceSaving.value) return { tone: 'busy', label: '保存中', title: '正在写入磁盘' }
  if (live.dirty.value) return { tone: 'pending', label: '自动保存', title: '修改会自动同步；Ctrl+S 立即写盘' }
  return { tone: 'ok', label: '已保存', title: '所有修改都已写入磁盘' }
})
const workspaceOfflineCachedAt = computed(() => {
  const cachedAt = currentLiveClient.value?.cachedAt.value
  return cachedAt ? new Date(cachedAt).toLocaleString() : ''
})
const workspaceIsImage = computed(() => selectedWorkspaceFile.value?.type === 'file' && selectedWorkspaceFile.value.mime?.startsWith('image/'))
const workspaceImageVersion = computed(() => {
  const file = selectedWorkspaceFile.value
  if (!file) return ''
  return `${file.modified || ''}:${file.size ?? ''}`
})
const workspaceIsOffice = computed(() => isOfficeFile(selectedWorkspaceFile.value))
const workspaceIsLegacyOffice = computed(() => isLegacyOfficeFile(selectedWorkspaceFile.value))
const workspaceIsPdf = computed(() => selectedWorkspaceFile.value?.type === 'file'
  && (selectedWorkspaceFile.value.extension?.toLowerCase() === '.pdf' || selectedWorkspaceFile.value.mime === 'application/pdf'))
const workspacePdfDocumentId = computed(() => `workspace-pdf:${fileTabKey({
  projectId: currentWorkspaceProjectId.value,
  path: selectedWorkspacePath.value,
})}:${workspaceImageVersion.value}`)
const workspacePdfUrl = computed(() => {
  if (!workspaceIsPdf.value) return ''
  // Pass the scope explicitly: an empty ID means global files, not the current route.
  const url = api.getFileDownloadUrl(selectedWorkspacePath.value, currentWorkspaceProjectId.value ?? '')
  return `${url}&v=${encodeURIComponent(workspaceImageVersion.value)}`
})
const workspaceIsLatex = computed(() => selectedWorkspaceFile.value?.type === 'file' && selectedWorkspaceFile.value.extension?.toLowerCase() === '.tex')
const workspaceCanCompileLatex = computed(() => workspaceIsLatex.value && !workspaceIsOfflineCopy.value)
const latexBuildVisible = ref(false)
const latexEngine = ref<LatexEngine>('xelatex')
type LatexBuildStatus = {
  active: boolean
  loading: boolean
  completed: boolean
  synctexAvailable: boolean
  buildId?: string
}
// Builds run on the server, so leaving a .tex file must not lose its build:
// each file remembers its entry, last build and whether the PDF was shown,
// and the panel reattaches to that build when the file is opened again.
const latexSessions = (() => {
  try { return parseLatexPreviewSessions(localStorage.getItem(LATEX_PREVIEW_STORAGE_KEY)) }
  catch { return new Map<string, LatexPreviewSession>() }
})()
const persistLatexSessions = () => {
  try { localStorage.setItem(LATEX_PREVIEW_STORAGE_KEY, serializeLatexPreviewSessions(latexSessions)) }
  catch { /* Browser storage is optional; in-memory previews still work. */ }
}
type LatexPanel = {
  key: string
  projectId: string | null
  entryPath: string
  buildId: string
  engine: LatexEngine
  targetId?: string
  status: LatexBuildStatus
  /** Located diagnostics of the shown build, in build-source coordinates. */
  diagnostics?: { buildId: string; items: LatexSourceDiagnostic[] }
}
const latexPanels = ref<LatexPanel[]>([])
const latexPanelInstances = new Map<string, InstanceType<typeof LatexBuildPanel>>()
const latexPreviewSlot = ref<HTMLElement | null>(null)
const latexResumeBuildId = ref('')
let latexBuildId = ''
// Set when a build was requested before the lazily loaded panel was mounted.
let latexBuildStartPending = false
const latexBuildStatus = ref<LatexBuildStatus>({
  active: false,
  loading: false,
  completed: false,
  synctexAvailable: false,
})
const latexEntryPath = ref('')
const latexPdfToggleLabel = computed(() => {
  if (!latexEntryPath.value) return '编译'
  return latexBuildVisible.value ? '隐藏 PDF' : '显示 PDF'
})
const latexPdfToggleTitle = computed(() => {
  if (!latexEntryPath.value) return '编译当前 LaTeX 文件 (Ctrl+Enter)'
  return latexBuildVisible.value ? '隐藏 PDF 预览' : '显示 PDF 预览'
})
const latexEntryDirectoryPath = computed(() => {
  const parts = latexEntryPath.value.split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
})
const latexSourceFile = computed(() => {
  const activePath = selectedWorkspacePath.value
  // Project builds snapshot the whole Project root, so SyncTeX expects the
  // Project-relative path. Global Files builds snapshot the entry directory
  // and therefore keep the historical entry-relative contract.
  if (isProjectWorkspace.value) return activePath || selectedWorkspaceFile.value?.name || ''
  const root = latexEntryDirectoryPath.value
  if (root && activePath.startsWith(`${root}/`)) return activePath.slice(root.length + 1)
  return selectedWorkspaceFile.value?.name || ''
})
const latexSourceLine = ref(1)
const latexSourceColumn = ref(1)
const latexCompileTargetId = computed(() => {
  if (!isProjectWorkspace.value || !latexEntryPath.value) return undefined
  const targetId = projectsStore.defaultLatexTarget
  const target = projectsStore.latexTargets.find(item => item.id === targetId)
  return target?.entry === latexEntryPath.value ? target.id : undefined
})
const activeLatexPanelKey = computed(() => workspaceIsLatex.value && latexEntryPath.value
  ? fileTabKey({ projectId: currentWorkspaceProjectId.value, path: latexEntryPath.value }) : '')
const workspaceIsHtml = computed(() => workspaceLanguage.value === 'html')
const htmlPreviewOpen = ref(false)
const htmlPreviewVisible = computed(() => workspaceIsHtml.value && htmlPreviewOpen.value)
const workspaceIsMarkdown = computed(() => workspaceLanguage.value === 'markdown')
// Prose sources get their own font size and a bounded line length.
const workspaceIsProse = computed(() => workspaceIsMarkdown.value || workspaceIsLatex.value || workspaceLanguage.value === 'latex')
const workspaceEditorFontSize = computed(() => workspaceIsProse.value ? theme.editor.proseFontSize : theme.editor.fontSize)
const workspaceEditorMaxLineWidth = computed(() => workspaceIsProse.value ? theme.editor.proseMaxLineWidth : 0)
const stepProseLineWidth = (direction: 1 | -1) => {
  theme.setEditorSetting('proseMaxLineWidth', stepProseMaxLineWidth(theme.editor.proseMaxLineWidth, direction))
}
const markdownViewMode = ref<MarkdownViewMode>('edit')
const markdownPreviewRef = ref<HTMLElement | null>(null)
const workspaceEditorRef = ref<InstanceType<typeof CodeEditor> | null>(null)
const latexBuildPanelRef = ref<InstanceType<typeof LatexBuildPanel> | null>(null)
const markdownSplitLayoutRef = ref<HTMLElement | null>(null)
const markdownSplitDividerRef = ref<HTMLElement | null>(null)
const latexSplitDividerRef = ref<HTMLElement | null>(null)
const markdownPreviewContent = ref('')
const markdownPreviewPending = computed(() => !!currentLiveClient.value
  && !currentLiveClient.value.ready.value
  && !markdownPreviewContent.value)
const markdownPreviewVisible = computed(() => workspaceIsMarkdown.value && (markdownViewMode.value === 'preview' || markdownViewMode.value === 'split'))
const markdownEditorVisible = computed(() => !workspaceIsMarkdown.value || markdownViewMode.value !== 'preview')
const markdownIsSplit = computed(() => workspaceIsMarkdown.value && markdownViewMode.value === 'split')
const markdownScrollLine = ref(1)
const markdownScrollPercent = ref(0)
const markdownViewportPercent = ref(100)
const markdownSplitRatio = ref(50)
const defaultMarkdownSplitEditorOnLeft = () => prefs.markdownSplitEditorPosition === 'left'
const markdownSplitEditorOnLeft = ref(defaultMarkdownSplitEditorOnLeft())
const markdownSplitResizeActive = ref(false)
// null = automatic: the editor pane takes the width its line limit needs and
// the PDF gets the rest. Dragging the divider stores a ratio (double-click
// the divider to return to automatic sizing).
const LATEX_SPLIT_RATIO_STORAGE_KEY = 'yarc-latex-split-ratio'
const latexSplitRatio = ref<number | null>(parseStoredSplitRatio(localStorage.getItem(LATEX_SPLIT_RATIO_STORAGE_KEY)))
const latexSplitResizeActive = ref(false)
const latexSplitEditorFirst = computed(() => prefs.latexSplitEditorPosition !== 'right')
watch(latexSplitRatio, (ratio) => {
  try {
    if (ratio === null) localStorage.removeItem(LATEX_SPLIT_RATIO_STORAGE_KEY)
    else localStorage.setItem(LATEX_SPLIT_RATIO_STORAGE_KEY, String(Math.round(ratio * 10) / 10))
  } catch { /* storage is optional */ }
})
const pendingMarkdownScroll = new Map<MarkdownScrollPane, number>()
let markdownScrollRestoreTimer: number | null = null
let markdownPreviewContentTimer: number | null = null
let markdownPreviewScrollFrame: number | null = null
let markdownAnchorCache: MarkdownPreviewSourceAnchor[] | null = null
let markdownPreviewResizeObserver: ResizeObserver | null = null
const invalidateMarkdownAnchors = () => { markdownAnchorCache = null }
const markdownLineCount = computed(() => Math.max(1, workspaceContent.value.split(/\r?\n/).length))
const markdownSplitLayoutStyle = computed<Record<string, string>>(() => ({
  '--markdown-editor-flex': String(markdownSplitRatio.value),
  '--markdown-preview-flex': String(100 - markdownSplitRatio.value),
}))
const latexSplitLayoutStyle = computed<Record<string, string> | undefined>(() => latexSplitRatio.value === null
  ? undefined
  : {
      '--latex-editor-flex': String(latexSplitRatio.value),
      '--latex-preview-flex': String(100 - latexSplitRatio.value),
    })

const clampMarkdownScrollLine = (line: number) => Math.min(markdownLineCount.value, Math.max(1, Math.round(line)))
const clampMarkdownSplitRatio = (ratio: number) => Math.min(80, Math.max(20, ratio))
const consumePendingMarkdownScroll = (pane: MarkdownScrollPane, line: number) => {
  const expected = pendingMarkdownScroll.get(pane)
  if (expected === undefined) return false
  pendingMarkdownScroll.delete(pane)
  return Math.abs(expected - line) <= 1
}

const getMarkdownPreviewSourceAnchors = (): MarkdownPreviewSourceAnchor[] => {
  const root = markdownPreviewRef.value
  if (!root) return []
  if (markdownAnchorCache) return markdownAnchorCache
  const rootRect = root.getBoundingClientRect()
  markdownAnchorCache = Array.from(root.querySelectorAll<HTMLElement>('[data-md-source-line]'))
    .map((element) => {
      const startLine = Number.parseInt(element.dataset.mdSourceLine || '', 10)
      const endLine = Number.parseInt(element.dataset.mdSourceLineEnd || '', 10)
      const rect = element.getBoundingClientRect()
      return {
        element,
        startLine,
        endLine: Number.isFinite(endLine) ? Math.max(startLine, endLine) : startLine,
        top: rect.top - rootRect.top + root.scrollTop,
        height: Math.max(1, rect.height),
      }
    })
    .filter((anchor) => Number.isFinite(anchor.startLine))
    .sort((a, b) => a.top - b.top || a.startLine - b.startLine)
  return markdownAnchorCache
}

watch(markdownPreviewRef, (root, previous) => {
  previous?.removeEventListener('load', invalidateMarkdownAnchors, true)
  markdownPreviewResizeObserver?.disconnect()
  invalidateMarkdownAnchors()
  if (!root) return
  root.addEventListener('load', invalidateMarkdownAnchors, true)
  markdownPreviewResizeObserver = new ResizeObserver(invalidateMarkdownAnchors)
  markdownPreviewResizeObserver.observe(root)
  if (root.firstElementChild) markdownPreviewResizeObserver.observe(root.firstElementChild)
}, { flush: 'post' })

watch([markdownPreviewContent, markdownPreviewVisible], () => {
  invalidateMarkdownAnchors()
  void nextTick(() => {
    const root = markdownPreviewRef.value
    markdownPreviewResizeObserver?.disconnect()
    if (root) markdownPreviewResizeObserver?.observe(root)
    if (root?.firstElementChild) markdownPreviewResizeObserver?.observe(root.firstElementChild)
  })
}, { flush: 'post' })

const readMarkdownPreviewScrollLine = () => {
  const root = markdownPreviewRef.value
  if (!root) return markdownScrollLine.value
  const anchors = getMarkdownPreviewSourceAnchors()
  if (!anchors.length) {
    const maxLine = Math.max(1, markdownLineCount.value - 1)
    const maxScroll = root.scrollHeight - root.clientHeight
    const percent = maxScroll > 0 ? root.scrollTop / maxScroll : 0
    return clampMarkdownScrollLine(1 + percent * maxLine)
  }

  const viewportTop = root.scrollTop + 1
  const containing = [...anchors].reverse().find((anchor) =>
    viewportTop >= anchor.top && viewportTop <= anchor.top + anchor.height)
  if (containing) {
    const ratio = (viewportTop - containing.top) / containing.height
    return clampMarkdownScrollLine(containing.startLine + ratio * (containing.endLine - containing.startLine))
  }

  const previous = [...anchors].reverse().find((anchor) => anchor.top <= viewportTop)
  const next = anchors.find((anchor) => anchor.top > viewportTop)
  if (!previous) return clampMarkdownScrollLine(next?.startLine || 1)
  if (!next || next.top <= previous.top) return clampMarkdownScrollLine(previous.endLine)
  const ratio = (viewportTop - previous.top) / (next.top - previous.top)
  return clampMarkdownScrollLine(previous.startLine + ratio * (next.startLine - previous.startLine))
}

const getMarkdownPreviewTopForLine = (line: number, anchors: MarkdownPreviewSourceAnchor[]) => {
  const target = clampMarkdownScrollLine(line)
  const containing = [...anchors].reverse().find((anchor) =>
    target >= anchor.startLine && target <= anchor.endLine)
  if (containing) {
    const ratio = containing.endLine > containing.startLine
      ? (target - containing.startLine) / (containing.endLine - containing.startLine)
      : 0
    return containing.top + ratio * containing.height
  }

  const previous = [...anchors].reverse().find((anchor) => anchor.startLine <= target)
  const next = anchors.find((anchor) => anchor.startLine > target)
  if (!previous) return next?.top || 0
  if (!next || next.startLine <= previous.startLine) return previous.top
  const ratio = (target - previous.startLine) / (next.startLine - previous.startLine)
  return previous.top + ratio * (next.top - previous.top)
}

const scrollMarkdownEditorToLine = (line: number, behavior: ScrollBehavior = 'auto') => {
  const target = clampMarkdownScrollLine(line)
  if (markdownViewMode.value === 'split') pendingMarkdownScroll.set('editor', target)
  workspaceEditorRef.value?.scrollToLine(target, behavior)
}

const scrollMarkdownPreviewToLine = (line: number, behavior: ScrollBehavior = 'smooth') => {
  const root = markdownPreviewRef.value
  if (!root) return
  const target = clampMarkdownScrollLine(line)
  const anchors = getMarkdownPreviewSourceAnchors()
  const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
  const top = anchors.length
    ? getMarkdownPreviewTopForLine(target, anchors)
    : maxScroll * ((target - 1) / Math.max(1, markdownLineCount.value - 1))
  if (markdownViewMode.value === 'split') pendingMarkdownScroll.set('preview', target)
  root.scrollTo({
    top: Math.min(maxScroll, Math.max(0, top)),
    behavior: markdownViewMode.value === 'split' ? 'auto' : behavior,
  })
}

const updateMarkdownPreviewScroll = () => {
  if (markdownPreviewScrollFrame !== null) return
  markdownPreviewScrollFrame = window.requestAnimationFrame(() => {
    markdownPreviewScrollFrame = null
    flushMarkdownPreviewScroll()
  })
}

const flushMarkdownPreviewScroll = () => {
  const root = markdownPreviewRef.value
  if (!root) return
  const maxScroll = root.scrollHeight - root.clientHeight
  markdownScrollPercent.value = maxScroll > 0 ? (root.scrollTop / maxScroll) * 100 : 0
  markdownViewportPercent.value = root.scrollHeight > 0
    ? Math.min(100, Math.max(8, (root.clientHeight / root.scrollHeight) * 100))
    : 100
  const line = readMarkdownPreviewScrollLine()
  markdownScrollLine.value = line
  const programmatic = consumePendingMarkdownScroll('preview', line)
  if (markdownViewMode.value === 'split' && !programmatic) scrollMarkdownEditorToLine(line)
}

const onMarkdownEditorScroll = (line: number) => {
  if (!workspaceIsMarkdown.value) return
  const normalized = clampMarkdownScrollLine(line)
  markdownScrollLine.value = normalized
  const programmatic = consumePendingMarkdownScroll('editor', normalized)
  if (markdownViewMode.value === 'split' && !programmatic) scrollMarkdownPreviewToLine(normalized, 'auto')
}

const getActiveMarkdownScrollLine = () => {
  if (!workspaceIsMarkdown.value) return 1
  if (markdownViewMode.value === 'preview') return readMarkdownPreviewScrollLine()
  if (markdownViewMode.value === 'split') return markdownScrollLine.value
  return workspaceEditorRef.value?.getScrollLine() ?? markdownScrollLine.value
}

const restoreMarkdownScrollPosition = (line = markdownScrollLine.value) => {
  const target = clampMarkdownScrollLine(line)
  markdownScrollLine.value = target
  pendingMarkdownScroll.clear()
  if (markdownPreviewVisible.value) scrollMarkdownPreviewToLine(target, 'auto')
  if (markdownEditorVisible.value) scrollMarkdownEditorToLine(target, 'auto')
  if (markdownPreviewVisible.value) void nextTick(updateMarkdownPreviewScroll)
}

const scrollMarkdownPreviewRailTo = (percent: number, behavior: ScrollBehavior = 'smooth') => {
  const target = Math.min(100, Math.max(0, percent))
  scrollMarkdownPreviewToLine(1 + (markdownLineCount.value - 1) * target / 100, behavior)
}

const onMarkdownPreviewRailPointerDown = (event: PointerEvent) => {
  const rail = event.currentTarget as HTMLElement
  rail.setPointerCapture(event.pointerId)
  const rect = rail.getBoundingClientRect()
  scrollMarkdownPreviewRailTo(((event.clientY - rect.top) / rect.height) * 100)
}

const onMarkdownPreviewRailPointerMove = (event: PointerEvent) => {
  const rail = event.currentTarget as HTMLElement
  if (!rail.hasPointerCapture(event.pointerId)) return
  const rect = rail.getBoundingClientRect()
  scrollMarkdownPreviewRailTo(((event.clientY - rect.top) / rect.height) * 100, 'auto')
}

const markdownSplitIsVertical = () => window.matchMedia('(max-width: 900px)').matches
const updateMarkdownSplitRatioFromPointer = (event: PointerEvent) => {
  const layout = markdownSplitLayoutRef.value
  if (!layout) return
  const rect = layout.getBoundingClientRect()
  const dividerSize = markdownSplitDividerRef.value
    ? (markdownSplitIsVertical() ? markdownSplitDividerRef.value.offsetHeight : markdownSplitDividerRef.value.offsetWidth)
    : 10
  const totalSize = Math.max(1, (markdownSplitIsVertical() ? rect.height : rect.width) - dividerSize)
  const pointerPosition = markdownSplitIsVertical()
    ? event.clientY - rect.top - dividerSize / 2
    : event.clientX - rect.left - dividerSize / 2
  const beforeDivider = Math.min(totalSize, Math.max(0, pointerPosition))
  const editorSize = markdownSplitEditorOnLeft.value ? beforeDivider : totalSize - beforeDivider
  markdownSplitRatio.value = clampMarkdownSplitRatio(editorSize / totalSize * 100)
}

const startMarkdownSplitResize = (event: PointerEvent) => {
  const divider = event.currentTarget as HTMLElement
  divider.setPointerCapture(event.pointerId)
  markdownSplitResizeActive.value = true
  updateMarkdownSplitRatioFromPointer(event)
}

const onMarkdownSplitResize = (event: PointerEvent) => {
  if (!markdownSplitResizeActive.value) return
  updateMarkdownSplitRatioFromPointer(event)
}

const endMarkdownSplitResize = (event: PointerEvent) => {
  markdownSplitResizeActive.value = false
  const divider = event.currentTarget as HTMLElement
  if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId)
}

const adjustMarkdownSplitRatio = (delta: number) => {
  const editorDelta = markdownSplitEditorOnLeft.value ? delta : -delta
  markdownSplitRatio.value = clampMarkdownSplitRatio(markdownSplitRatio.value + editorDelta)
}

const updateLatexSplitRatioFromPointer = (event: PointerEvent) => {
  const layout = markdownSplitLayoutRef.value
  if (!layout) return
  const rect = layout.getBoundingClientRect()
  const isVertical = markdownSplitIsVertical()
  const dividerSize = latexSplitDividerRef.value
    ? (isVertical ? latexSplitDividerRef.value.offsetHeight : latexSplitDividerRef.value.offsetWidth)
    : 10
  latexSplitRatio.value = splitRatioFromPointer({
    pointer: isVertical ? event.clientY : event.clientX,
    start: isVertical ? rect.top : rect.left,
    size: isVertical ? rect.height : rect.width,
    dividerSize,
    editorFirst: latexSplitEditorFirst.value,
  })
}

/** The ratio currently on screen, also while sizing automatically. */
const currentLatexSplitRatio = () => {
  if (latexSplitRatio.value !== null) return latexSplitRatio.value
  const layout = markdownSplitLayoutRef.value
  const editor = layout?.querySelector<HTMLElement>(':scope > .workspace-code-editor')
  const preview = layout?.querySelector<HTMLElement>(':scope > .workspace-latex-preview-pane')
  if (!editor || !preview) return 50
  const vertical = markdownSplitIsVertical()
  return splitRatioFromSizes(
    vertical ? editor.offsetHeight : editor.offsetWidth,
    vertical ? preview.offsetHeight : preview.offsetWidth,
  )
}

const resetLatexSplitRatio = () => {
  latexSplitRatio.value = null
}

// ── LaTeX layout menu: split / editor only / PDF only, plus focus mode ──
const latexPdfOnly = ref(false)
const latexLayoutMenuOpen = ref(false)
const latexView = computed<'split' | 'editor' | 'pdf'>(() => !latexBuildVisible.value ? 'editor' : latexPdfOnly.value ? 'pdf' : 'split')
watch(latexBuildVisible, (visible) => { if (!visible) latexPdfOnly.value = false })
const setLatexView = (view: 'split' | 'editor' | 'pdf') => {
  latexLayoutMenuOpen.value = false
  return animateLayout(async () => {
    if (view === 'editor') {
      latexBuildVisible.value = false
      return
    }
    latexPdfOnly.value = view === 'pdf'
    // Opens the last PDF, or compiles when there is none yet.
    if (!latexBuildVisible.value) await toggleLatexBuild()
  })
}

// Focus mode hides the side panel and the chat; leaving restores both.
const focusMode = ref(false)
let focusModeRestore: { sidebar: boolean; chat: boolean } | null = null
const toggleFocusMode = () => {
  latexLayoutMenuOpen.value = false
  return animateLayout(applyFocusModeToggle, 'focus')
}
const applyFocusModeToggle = () => {
  if (focusMode.value) {
    focusMode.value = false
    if (focusModeRestore) {
      sidebarOpen.value = focusModeRestore.sidebar
      chatOpen.value = focusModeRestore.chat
    }
    focusModeRestore = null
    return
  }
  focusModeRestore = { sidebar: sidebarOpen.value, chat: chatOpen.value }
  focusMode.value = true
  sidebarOpen.value = false
  chatOpen.value = false
}
// Opening either panel by hand ends focus mode without restoring.
watch(sidebarOpen, (open) => {
  if (open && focusMode.value) {
    focusMode.value = false
    focusModeRestore = null
  }
})

const swapLatexSplitPanes = () => {
  prefs.latexSplitEditorPosition = latexSplitEditorFirst.value ? 'right' : 'left'
}

const startLatexSplitResize = (event: PointerEvent) => {
  const divider = event.currentTarget as HTMLElement
  divider.setPointerCapture(event.pointerId)
  latexSplitResizeActive.value = true
  updateLatexSplitRatioFromPointer(event)
}

const onLatexSplitResize = (event: PointerEvent) => {
  if (!latexSplitResizeActive.value) return
  updateLatexSplitRatioFromPointer(event)
}

const endLatexSplitResize = (event: PointerEvent) => {
  latexSplitResizeActive.value = false
  const divider = event.currentTarget as HTMLElement
  if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId)
}

/** Arrow keys move the divider; delta is along the axis, not editor share. */
const adjustLatexSplitRatio = (delta: number) => {
  const editorDelta = latexSplitEditorFirst.value ? delta : -delta
  latexSplitRatio.value = clampSplitRatio(currentLatexSplitRatio() + editorDelta)
}

const swapMarkdownSplitPanes = () => {
  markdownSplitEditorOnLeft.value = !markdownSplitEditorOnLeft.value
}

const syncMarkdownPreviewContent = (content: string, immediate = false) => {
  if (markdownPreviewContentTimer !== null) window.clearTimeout(markdownPreviewContentTimer)
  markdownPreviewContentTimer = null
  // The hidden pane must not parse or render on every editor transaction.
  if (!markdownPreviewVisible.value) return
  if (immediate) {
    markdownPreviewContent.value = content
    return
  }
  markdownPreviewContentTimer = window.setTimeout(() => {
    markdownPreviewContentTimer = null
    markdownPreviewContent.value = content
  }, 80)
}

const scheduleMarkdownScrollRestore = () => {
  if (!markdownPreviewVisible.value) return
  if (markdownScrollRestoreTimer !== null) window.clearTimeout(markdownScrollRestoreTimer)
  markdownScrollRestoreTimer = window.setTimeout(() => {
    markdownScrollRestoreTimer = null
    void nextTick(() => {
      if (markdownPreviewVisible.value) restoreMarkdownScrollPosition(markdownScrollLine.value)
    })
  }, 120)
}

watch(workspaceContent, (content) => {
  syncMarkdownPreviewContent(content)
})
watch(markdownPreviewContent, scheduleMarkdownScrollRestore, { flush: 'post' })
watch(markdownPreviewVisible, (visible) => {
  syncMarkdownPreviewContent(workspaceContent.value, true)
  if (visible) void nextTick(() => restoreMarkdownScrollPosition(markdownScrollLine.value))
})

const markdownPreviewHeadings = computed(() => {
  const lines = markdownPreviewContent.value.split(/\r?\n/)
  const lastLine = Math.max(1, lines.length - 1)

  return lines.flatMap((line, index) => {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) return []
    return [{
      title: match[2].replace(/[`*_]/g, '').trim(),
      level: match[1].length,
      line: index + 1,
      percent: (index / lastLine) * 100,
    }]
  })
})

// ── Editor / preview status bar ──
const workspaceStatsContent = ref('')
let workspaceStatsTimer: number | null = null
watch([workspaceContent, selectedWorkspacePath], ([content, path], [, previousPath]) => {
  if (workspaceStatsTimer !== null) window.clearTimeout(workspaceStatsTimer)
  if (path !== previousPath) {
    workspaceStatsContent.value = content
    return
  }
  workspaceStatsTimer = window.setTimeout(() => {
    workspaceStatsTimer = null
    workspaceStatsContent.value = content
  }, 200)
})
const workspaceDocStats = computed(() => {
  const text = workspaceStatsContent.value
  // CJK has no spaces, so count CJK codepoints individually and latin runs as words.
  const cjk = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/g)?.length || 0
  const words = text.replace(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/g, ' ').match(/[A-Za-z0-9_'\u2019-]+/g)?.length || 0
  return {
    chars: [...text].length,
    words: cjk + words,
    lines: text ? text.split(/\r?\n/).length : 0,
  }
})

// ── Markdown preview find (Ctrl/Cmd+F) ──
const mdSearchOpen = ref(false)
const mdSearchQuery = ref('')
const mdSearchInput = ref<HTMLInputElement | null>(null)
const mdSearchIndex = ref(0)
const mdSearchTotal = ref(0)

const clearMarkdownSearchMarks = () => {
  const root = markdownPreviewRef.value
  if (!root) return
  for (const mark of Array.from(root.querySelectorAll('mark[data-md-find]'))) {
    const parent = mark.parentNode
    if (!parent) continue
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark)
    parent.normalize()
  }
}

const applyMarkdownSearchMarks = () => {
  const root = markdownPreviewRef.value
  clearMarkdownSearchMarks()
  mdSearchTotal.value = 0
  if (!root) return

  const needle = mdSearchQuery.value.toLowerCase()
  if (!needle) return

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node as Text)

  let count = 0
  for (const node of textNodes) {
    const text = node.nodeValue || ''
    const lower = text.toLowerCase()
    if (!lower.includes(needle)) continue

    const frag = document.createDocumentFragment()
    let cursor = 0
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, cursor)) {
      if (at > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, at)))
      const mark = document.createElement('mark')
      mark.dataset.mdFind = String(count++)
      mark.textContent = text.slice(at, at + needle.length)
      frag.appendChild(mark)
      cursor = at + needle.length
    }
    if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)))
    node.parentNode?.replaceChild(frag, node)
  }

  mdSearchTotal.value = count
  mdSearchIndex.value = count ? Math.min(mdSearchIndex.value, count - 1) : 0
  focusMarkdownSearchMatch()
}

const focusMarkdownSearchMatch = () => {
  const root = markdownPreviewRef.value
  if (!root) return
  const marks = root.querySelectorAll<HTMLElement>('mark[data-md-find]')
  marks.forEach((mark, i) => mark.classList.toggle('current', i === mdSearchIndex.value))
  marks[mdSearchIndex.value]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

const stepMarkdownSearch = (delta: number) => {
  if (!mdSearchTotal.value) return
  mdSearchIndex.value = (mdSearchIndex.value + delta + mdSearchTotal.value) % mdSearchTotal.value
  focusMarkdownSearchMatch()
}

const closeMarkdownSearch = () => {
  mdSearchOpen.value = false
  mdSearchQuery.value = ''
  mdSearchIndex.value = 0
  clearMarkdownSearchMarks()
  mdSearchTotal.value = 0
}

const openMarkdownSearch = () => {
  mdSearchOpen.value = true
  void nextTick(() => {
    mdSearchInput.value?.focus()
    mdSearchInput.value?.select()
  })
}

watch(mdSearchQuery, () => {
  mdSearchIndex.value = 0
  applyMarkdownSearchMarks()
})

const setMarkdownViewMode = (mode: MarkdownViewMode) => {
  if (!workspaceIsMarkdown.value && mode !== 'edit') return
  const currentLine = getActiveMarkdownScrollLine()
  markdownScrollLine.value = currentLine
  pendingMarkdownScroll.clear()
  if (mode === 'edit' || mode === 'live') closeMarkdownSearch()
  if (mode === 'split' && markdownViewMode.value !== 'split') {
    markdownSplitEditorOnLeft.value = defaultMarkdownSplitEditorOnLeft()
  }
  markdownViewMode.value = mode
  void nextTick(() => restoreMarkdownScrollPosition(currentLine))
}

// Re-mark after the rendered HTML is replaced, otherwise old marks are lost silently.
watch([markdownPreviewContent, markdownPreviewVisible], () => {
  if (!mdSearchOpen.value || !mdSearchQuery.value) return
  void nextTick(applyMarkdownSearchMarks)
})

watch([selectedWorkspacePath, markdownViewMode], ([path, mode], [previousPath]) => {
  if (mdSearchOpen.value && (path !== previousPath || mode === 'edit' || mode === 'live')) closeMarkdownSearch()
})

watch(() => currentLiveClient.value?.content.value, (content) => {
  const live = currentLiveClient.value
  if (!live || content === undefined) return
  workspaceContent.value = content
  if (!live.dirty.value && !live.saving.value && !live.conflict.value && !live.offline.value) {
    workspaceSavedContent.value = content
  }
})
watch(() => currentLiveClient.value?.language.value, (language) => {
  if (currentLiveClient.value && language) workspaceLanguage.value = language
})
watch(() => currentLiveClient.value?.modified.value, (modified) => {
  if (currentLiveClient.value && modified) workspaceModified.value = modified
})
const persistRecentWorkspaceFiles = () => {
  const items = recentWorkspaceFiles.value.map(({ children, ...node }) => ({
    ...node,
    projectName: node.projectId ? workspaceFileProjectName(node) : null,
  }))
  try {
    localStorage.setItem(WORKSPACE_RECENT_FILES_KEY, JSON.stringify(items.slice(0, WORKSPACE_RECENT_FILES_LIMIT)))
  } catch {
    // Keep the in-memory switcher usable when browser storage is unavailable.
  }
}

watch(() => projectsStore.currentProject, (project) => {
  if (!project) return
  recentWorkspaceFiles.value = recentWorkspaceFiles.value.map(file =>
    file.projectId === project.id ? { ...file, projectName: project.name } : file)
  persistRecentWorkspaceFiles()
})

const touchWorkspaceFile = (node: FileNode) => {
  if (!isWorkspaceFile(node)) return
  recentWorkspaceFiles.value = rememberWorkspaceFile(recentWorkspaceFiles.value, asWorkspaceRecentFile(node))
  persistRecentWorkspaceFiles()
}

// Deleted or moved files must not resurrect their old editor state (undo
// history) if a new file later appears at the same path.
const forgetWorkspaceEditorStates = (projectId: string | null, path: string) => {
  const affected = (key: string) => {
    const file = parseFileTabKey(key)
    return !!file && file.projectId === projectId && (file.path === path || file.path.startsWith(`${path}/`))
  }
  forgetEditorDocuments(affected)
  // An unmounting editor stashes its document once more; drop that too.
  void nextTick(() => forgetEditorDocuments(affected))
}

const removeRecentWorkspacePath = (path: string) => {
  forgetWorkspaceEditorStates(currentWorkspaceProjectId.value, path)
  for (const liveClient of Array.from(liveFiles.clients.values())) {
    if (liveClient.path === path || liveClient.path.startsWith(`${path}/`)) liveClient.close()
  }
  recentWorkspaceFiles.value = removeRecentWorkspaceFiles(recentWorkspaceFiles.value, currentWorkspaceProjectId.value, path)
  openWorkspaceTabs.value = openWorkspaceTabs.value.filter((tab) => tab.file.path !== path && !tab.file.path.startsWith(`${path}/`))
  const affected = (candidate: string) => candidate === path || candidate.startsWith(`${path}/`)
  for (const [key, session] of latexSessions) {
    if (session.projectId === currentWorkspaceProjectId.value && (affected(session.path) || affected(session.entryPath))) latexSessions.delete(key)
  }
  latexPanels.value = latexPanels.value.filter(panel => panel.projectId !== currentWorkspaceProjectId.value || !affected(panel.entryPath))
  persistLatexSessions()
  persistRecentWorkspaceFiles()
}

const snapshotCurrentWorkspaceTab = () => {
  const file = selectedWorkspaceFile.value
  if (!isWorkspaceFile(file)) return
  if (workspaceIsLatex.value && latexEntryPath.value) {
    rememberLatexPreviewSession(latexSessions, {
      projectId: currentWorkspaceProjectId.value,
      path: file.path,
      entryPath: latexEntryPath.value,
      buildId: latexBuildId,
      visible: latexBuildVisible.value,
      engine: latexEngine.value,
    })
    persistLatexSessions()
  }
  const tab: WorkspaceFileTab = {
    file: { ...file, children: undefined },
    content: workspaceContent.value,
    savedContent: workspaceSavedContent.value,
    language: workspaceLanguage.value,
    modified: workspaceModified.value,
    markdownViewMode: workspaceIsMarkdown.value ? markdownViewMode.value : 'edit',
    markdownScrollLine: workspaceIsMarkdown.value ? getActiveMarkdownScrollLine() : 1,
    markdownSplitRatio: markdownSplitRatio.value,
    markdownSplitEditorOnLeft: markdownSplitEditorOnLeft.value,
    htmlPreviewOpen: htmlPreviewVisible.value,
    lastAccessedAt: Date.now(),
  }
  openWorkspaceTabs.value = [tab, ...openWorkspaceTabs.value.filter((item) => item.file.path !== file.path)].slice(0, WORKSPACE_RECENT_FILES_LIMIT)
}

const restoreWorkspaceTab = (tab: WorkspaceFileTab, node: FileNode) => {
  currentLiveClient.value = liveFiles.get(node.path)
  selectedWorkspaceFile.value = node
  workspaceContent.value = currentLiveClient.value?.content.value ?? tab.content
  workspaceSavedContent.value = currentLiveClient.value?.content.value ?? tab.savedContent
  workspaceLanguage.value = currentLiveClient.value?.language.value ?? tab.language
  workspaceModified.value = currentLiveClient.value?.modified.value ?? tab.modified
  const restoredLine = tab.markdownScrollLine ?? 1
  markdownViewMode.value = tab.markdownViewMode ?? 'edit'
  markdownScrollLine.value = restoredLine
  markdownSplitRatio.value = clampMarkdownSplitRatio(tab.markdownSplitRatio ?? 50)
  markdownSplitEditorOnLeft.value = tab.markdownSplitEditorOnLeft ?? defaultMarkdownSplitEditorOnLeft()
  htmlPreviewOpen.value = tab.htmlPreviewOpen
  workspaceContentLoading.value = false
  tab.lastAccessedAt = Date.now()
  void nextTick(() => restoreMarkdownScrollPosition(restoredLine))
}

const workspaceSwitcherItems = computed(() => {
  const byKey = new Map<string, WorkspaceRecentFile>()
  const add = (file: WorkspaceRecentFile) => {
    const key = workspaceFileKey(file)
    if (!byKey.has(key)) byKey.set(key, file)
  }
  if (isWorkspaceFile(selectedWorkspaceFile.value)) add(asWorkspaceRecentFile(selectedWorkspaceFile.value))
  for (const file of recentWorkspaceFiles.value) add(file)
  for (const tab of [...openWorkspaceTabs.value].sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)) {
    if (isWorkspaceFile(tab.file)) add(asWorkspaceRecentFile(tab.file))
  }
  return Array.from(byKey.values()).slice(0, WORKSPACE_RECENT_FILES_LIMIT)
})

// File context menu
const fileContextMenu = ref<{
  visible: boolean
  x: number
  y: number
  node: FileNode | null
}>({ visible: false, x: 0, y: 0, node: null })

const openFileContextMenu = (e: MouseEvent, node: FileNode | null) => {
  const menuW = 200, menuH = 300, pad = 8
  let x = e.clientX, y = e.clientY
  if (x + menuW > window.innerWidth - pad) x = window.innerWidth - menuW - pad
  if (y + menuH > window.innerHeight - pad) y = window.innerHeight - menuH - pad
  fileContextMenu.value = { visible: true, x, y, node }
}

const closeFileContextMenu = () => {
  fileContextMenu.value.visible = false
}

const fileTreeRef = ref<any>(null)

// Inline create state
const creatingParentPath = ref<string | undefined>(undefined) // undefined = not creating, '' = root, 'path' = inside dir
const creatingType = ref<'file' | 'directory'>('file')

function isPapersWorkspacePath(path?: string | null) {
  if (isProjectWorkspace.value) return false
  const normalized = (path || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  return normalized === 'papers' || normalized.startsWith('papers/')
}

const startCreate = (parentPath: string, type: 'file' | 'directory') => {
  if (isPapersWorkspacePath(parentPath)) {
    filesError.value = 'papers/ 是受保护目录，不能在文件管理器中修改'
    return
  }
  creatingParentPath.value = parentPath
  creatingType.value = type
}

const cancelCreate = () => {
  creatingParentPath.value = undefined
}

const openWorkspaceUploadPicker = (parentPath = '') => {
  if (isPapersWorkspacePath(parentPath)) {
    filesError.value = 'papers/ 是受保护目录，不能在文件管理器中修改'
    return
  }
  workspaceUploadTargetPath.value = parentPath
  if (workspaceUploadInput.value) workspaceUploadInput.value.value = ''
  workspaceUploadInput.value?.click()
}

const uploadWorkspaceFiles = async (files: File[], parentPath = '') => {
  if (workspaceUploading.value) return
  const uploadFiles = files.filter((file) => file.size >= 0)
  if (!uploadFiles.length) return
  if (isPapersWorkspacePath(parentPath)) {
    filesError.value = 'papers/ 是受保护目录，不能在文件管理器中修改'
    return
  }

  workspaceUploading.value = true
  filesError.value = ''
  const uploaded: FileNode[] = []
  const errors: string[] = []

  for (const file of uploadFiles) {
    try {
      const res = await api.uploadFile(parentPath, file)
      uploaded.push(res.file as FileNode)
    } catch (err) {
      errors.push(`${file.name}: ${(err as Error).message || '上传失败'}`)
    }
  }

  try {
    await refreshWorkspaceDirectory(parentPath)
    if (uploaded.length === 1) {
      const uploadedNode = findWorkspaceNode(workspaceFiles.value, uploaded[0].path) || uploaded[0]
      if (uploadedNode.type === 'file') await selectWorkspaceFile(uploadedNode)
    }
  } finally {
    workspaceUploading.value = false
  }

  if (errors.length) {
    filesError.value = uploaded.length
      ? `已上传 ${uploaded.length} 个文件，${errors.length} 个失败：${errors.join('；')}`
      : `上传失败：${errors.join('；')}`
  }
}

const handleWorkspaceUploadInput = (event: Event) => {
  const files = Array.from((event.target as HTMLInputElement).files || [])
  void uploadWorkspaceFiles(files, workspaceUploadTargetPath.value)
}

const handleCreate = async (parentPath: string, name: string, type: 'file' | 'directory') => {
  creatingParentPath.value = undefined
  const path = joinWorkspacePath(parentPath, name)
  try {
    if (type === 'directory') {
      await api.createDirectory(path)
    } else {
      await api.createFile(path)
    }
    await refreshWorkspaceDirectory(parentPath)
  } catch (err) {
    filesError.value = (err as Error).message || `创建${type === 'directory' ? '文件夹' : '文件'}失败`
  }
}

const settingsSections = [
  { id: 'general', label: '通用', icon: '⚙️' },
  { id: 'ai', label: 'AI', icon: '🤖' },
  { id: 'appearance', label: '外观', icon: '🎨' },
  { id: 'integrations', label: '集成', icon: '🔌' },
  { id: 'data', label: '数据', icon: '📊' },
  { id: 'system', label: '系统', icon: '🔧' },
]

const openSettingsSection = (section: string) => {
  settingsSection.value = section
  sidebarMode.value = 'settings'
  if (isMobile.value) mobileSidebar.value = false
  void router.push({ name: 'settings', query: { section } }).catch(() => {})
}

const setWorkspaceDirectoryLoading = (path: string, loading: boolean) => {
  const next = new Set(workspaceDirectoryLoading.value)
  if (loading) next.add(path)
  else next.delete(path)
  workspaceDirectoryLoading.value = next
}

const loadWorkspaceDirectory = (node: FileNode): Promise<boolean> => {
  if (node.type !== 'directory' || node.children !== undefined) return Promise.resolve(true)

  const existing = workspaceDirectoryLoads.get(node.path)
  if (existing) return existing

  const path = node.path
  const generation = workspaceLoadGeneration
  setWorkspaceDirectoryLoading(path, true)
  const request = (async () => {
    try {
      const response = await api.getFileTree(path)
      if (generation !== workspaceLoadGeneration) return false
      workspaceFiles.value = replaceWorkspaceDirectoryChildren(workspaceFiles.value, path, response.files as FileNode[])
      workspaceFilesStale = false
      workspaceTreeFromCache.value = false
      filesError.value = ''
      void putOfflineWorkspaceTree(workspaceFiles.value, isProjectWorkspace.value ? `project:${projectWorkspaceId.value}` : 'global')
      return true
    } catch (err) {
      if (generation === workspaceLoadGeneration) {
        filesError.value = (err as Error).message || `加载目录失败：${path}`
      }
      return false
    } finally {
      if (generation === workspaceLoadGeneration) setWorkspaceDirectoryLoading(path, false)
    }
  })()
  workspaceDirectoryLoads.set(path, request)
  void request.then(
    () => {
      if (workspaceDirectoryLoads.get(path) === request) workspaceDirectoryLoads.delete(path)
    },
    () => {
      if (workspaceDirectoryLoads.get(path) === request) workspaceDirectoryLoads.delete(path)
    },
  )
  return request
}

const refreshWorkspaceDirectory = async (path = '') => {
  const generation = workspaceLoadGeneration
  const response = await api.getFileTree(path || undefined)
  if (generation !== workspaceLoadGeneration) return false
  workspaceFiles.value = path
    ? replaceWorkspaceDirectoryChildren(workspaceFiles.value, path, response.files as FileNode[])
    : mergeWorkspaceTree(response.files as FileNode[], workspaceFiles.value)
  workspaceFilesStale = false
  workspaceTreeFromCache.value = false
  void putOfflineWorkspaceTree(workspaceFiles.value, isProjectWorkspace.value ? `project:${projectWorkspaceId.value}` : 'global')
  return true
}

const findDeepestWorkspaceDirectory = (nodes: FileNode[], targetPath: string): FileNode | null => {
  const segments = targetPath.split('/').filter(Boolean)
  segments.pop()
  let currentNodes = nodes
  let currentPath = ''
  let deepest: FileNode | null = null

  for (const segment of segments) {
    currentPath = currentPath ? `${currentPath}/${segment}` : segment
    const node = currentNodes.find(candidate => candidate.path === currentPath)
    if (!node || node.type !== 'directory') break
    deepest = node
    currentNodes = node.children || []
  }
  return deepest
}

const ensureWorkspaceNodeLoaded = async (path: string): Promise<FileNode | null> => {
  const generation = workspaceLoadGeneration
  let node = findWorkspaceNode(workspaceFiles.value, path)
  let lastHydratedPath = ''

  while (!node) {
    const directory = findDeepestWorkspaceDirectory(workspaceFiles.value, path)
    if (!directory || directory.path === lastHydratedPath) break

    if (!await loadWorkspaceDirectory(directory)) return null
    if (generation !== workspaceLoadGeneration) return null
    lastHydratedPath = directory.path
    node = findWorkspaceNode(workspaceFiles.value, path)
  }

  return node
}

const removeWorkspaceTreePath = (nodes: FileNode[], path: string): FileNode[] => nodes
  .filter(node => node.path !== path)
  .map(node => node.children && path.startsWith(`${node.path}/`)
    ? { ...node, children: removeWorkspaceTreePath(node.children, path) }
    : node)

const removeWorkspacePathLocally = (path: string) => {
  const normalizedPath = normalizeWorkspaceFilePath(path)
  if (!normalizedPath) return
  workspaceFiles.value = removeWorkspaceTreePath(workspaceFiles.value, normalizedPath)
  workspaceFilesStale = false
  void putOfflineWorkspaceTree(workspaceFiles.value, isProjectWorkspace.value ? `project:${projectWorkspaceId.value}` : 'global')

  if (selectedWorkspacePath.value === normalizedPath || selectedWorkspacePath.value.startsWith(`${normalizedPath}/`)) {
    selectedWorkspaceFile.value = null
    localStorage.removeItem(workspaceFileStorageKey.value)
    clearWorkspaceEditor()
  }
  removeRecentWorkspacePath(normalizedPath)
}

const clearWorkspaceEditor = () => {
  currentLiveClient.value = null
  latexBuildVisible.value = false
  latexEntryPath.value = ''
  latexResumeBuildId.value = ''
  latexBuildId = ''
  latexBuildStartPending = false
  workspaceContent.value = ''
  workspaceSavedContent.value = ''
  workspaceLanguage.value = 'plaintext'
  workspaceModified.value = ''
  markdownViewMode.value = 'edit'
  markdownScrollLine.value = 1
  markdownScrollPercent.value = 0
  markdownSplitRatio.value = 50
  markdownSplitEditorOnLeft.value = defaultMarkdownSplitEditorOnLeft()
  htmlPreviewOpen.value = false
  pendingMarkdownScroll.clear()
}

// The router keeps PapersPage mounted while moving between project routes so
// the shell can animate instead of flashing through a full remount. Reset the
// file scope explicitly before a new project tree is requested; otherwise a
// selected file/live editor from the previous route can briefly leak into the
// next project.
const resetWorkspaceScope = () => {
  workspaceLoadGeneration += 1
  workspaceFilesRequestController?.abort()
  workspaceFilesRequestController = null
  workspaceDirectoryLoads.clear()
  workspaceDirectoryLoading.value = new Set()
  workspaceFilesRefreshPaths.clear()
  workspaceFilesRefreshAll = false
  if (workspaceFilesRefreshTimer !== null) {
    window.clearTimeout(workspaceFilesRefreshTimer)
    workspaceFilesRefreshTimer = null
  }
  void liveFiles.releaseAll()
  workspaceFiles.value = []
  workspaceFilesLoaded.value = false
  workspaceFilesStale = true
  workspaceTreeFromCache.value = false
  selectedWorkspaceFile.value = null
  openWorkspaceTabs.value = []
  // Recent entries carry their own scope and remain available across projects.
  filesError.value = ''
  resetWorkspaceFilesLoading()
  workspaceContentLoading.value = false
  workspaceSaving.value = false
  workspaceUploading.value = false
  workspaceOpeningSystem.value = false
  workspaceUploadTargetPath.value = ''
  projectHistoryCompareRequestId += 1
  projectHistoryCompare.value = null
  projectHistoryCompareExpanded.value = new Set()
  projectHistoryCompareError.value = ''
  projectHistoryCompareLoading.value = false
  clearWorkspaceEditor()
  // Reset only in-memory state; keep each workspace's active file for reload.
}

const joinWorkspacePath = (...parts: Array<string | undefined | null>) =>
  parts.filter(Boolean).join('/').replace(/\/+/g, '/').replace(/^\//, '')

const fileContextCreateParentPath = () => {
  const node = fileContextMenu.value.node
  return node?.type === 'directory' ? node.path : workspaceParentPath(node?.path || '')
}

const canCreateInFileContext = () => !isPapersWorkspacePath(fileContextCreateParentPath())

const loadWorkspaceFiles = async (silent = false) => {
  const generation = ++workspaceLoadGeneration
  workspaceFilesRequestController?.abort()
  const requestController = new AbortController()
  workspaceFilesRequestController = requestController
  workspaceDirectoryLoads.clear()
  workspaceDirectoryLoading.value = new Set()
  const cacheKey = isProjectWorkspace.value ? `project:${projectWorkspaceId.value}` : 'global'
  const loadingToken = silent ? null : beginWorkspaceFilesLoading()
  filesError.value = ''
  try {
    const res = await api.getFileTree(undefined, { signal: requestController.signal })
    if (generation !== workspaceLoadGeneration) return
    const previousTree = workspaceTreeFromCache.value ? [] : workspaceFiles.value
    workspaceFiles.value = mergeWorkspaceTree(res.files, previousTree)
    workspaceFilesLoaded.value = true
    workspaceFilesStale = false
    workspaceTreeFromCache.value = false
    void putOfflineWorkspaceTree(workspaceFiles.value, cacheKey)
    if (selectedWorkspacePath.value) {
      selectedWorkspaceFile.value = findWorkspaceNode(workspaceFiles.value, selectedWorkspacePath.value) || selectedWorkspaceFile.value
    }
  } catch (err) {
    if (generation !== workspaceLoadGeneration) return
    const cachedTree = await getOfflineWorkspaceTree(cacheKey)
    if (generation !== workspaceLoadGeneration) return
    if (cachedTree?.files && Array.isArray(cachedTree.files)) {
      workspaceFiles.value = cachedTree.files as FileNode[]
      workspaceFilesLoaded.value = true
      workspaceTreeFromCache.value = true
      if (selectedWorkspacePath.value) {
        selectedWorkspaceFile.value = findWorkspaceNode(workspaceFiles.value, selectedWorkspacePath.value) || selectedWorkspaceFile.value
      }
    } else {
      workspaceTreeFromCache.value = false
      filesError.value = (err as Error).message || '加载文件失败'
    }
  } finally {
    if (workspaceFilesRequestController === requestController) workspaceFilesRequestController = null
    if (loadingToken) finishWorkspaceFilesLoading(loadingToken)
  }
}

const loadWorkspaceFilesAndRestore = async () => {
  // Run independently of library/model initialization. Late responses must not
  // restore another scope's file or replace a file explicitly opened meanwhile.
  const storageKey = workspaceFileStorageKey.value
  const generation = workspaceLoadGeneration + 1
  const canRestore = () => generation === workspaceLoadGeneration
    && storageKey === workspaceFileStorageKey.value
    && sidebarMode.value === 'files'
    && !selectedWorkspaceFile.value
  await loadWorkspaceFiles()
  if (!canRestore()) return
  const savedPath = localStorage.getItem(storageKey)
  if (savedPath && workspaceFiles.value.length) {
    try {
      const node = await ensureWorkspaceNodeLoaded(savedPath)
      if (canRestore() && node?.type === 'file') await selectWorkspaceFile(node)
    } catch (err) {
      if (canRestore()) filesError.value = (err as Error).message || '恢复文件失败'
    }
  }
}

const loadIeeeJournalPreferences = async () => {
  ieeeJournalLoading.value = true
  ieeeJournalError.value = ''
  try {
    const response = await api.getIeeeJournalBrowserPreferences()
    ieeeJournalPreferences.value = response.preferences
    const savedView = readPersistedLibraryView()
    const requestedJournalId = savedView?.kind === 'ieee_journal'
      ? savedView.id
      : localStorage.getItem('yarc_ieee_journal_id') || ''
    if (ieeeJournalPreferences.value.journals.some(journal => journal.id === requestedJournalId)) {
      selectedIeeeJournalId.value = requestedJournalId
    } else if (!ieeeJournalPreferences.value.journals.some(journal => journal.id === selectedIeeeJournalId.value)) {
      selectedIeeeJournalId.value = ieeeJournalPreferences.value.journals[0]?.id || ''
      if (selectedIeeeJournalId.value) localStorage.setItem('yarc_ieee_journal_id', selectedIeeeJournalId.value)
      else localStorage.removeItem('yarc_ieee_journal_id')
    }
  } catch (err) {
    ieeeJournalError.value = (err as Error).message || '加载 IEEE 期刊失败'
  } finally {
    ieeeJournalLoading.value = false
  }
}

const ieeeJournalIdFrom = (displayName: string, publicationNumber: string) => {
  const base = displayName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  const existing = new Set(ieeeJournalPreferences.value.journals.map(journal => journal.id))
  let id = base || `journal-${publicationNumber}`
  let suffix = 2
  while (existing.has(id)) id = `${(base || `journal-${publicationNumber}`).slice(0, 56)}-${suffix++}`
  return id
}

const addIeeeJournal = async () => {
  const displayName = newIeeeJournal.value.displayName.trim()
  const publicationTitle = newIeeeJournal.value.publicationTitle.trim()
  const publicationNumber = newIeeeJournal.value.publicationNumber.trim()
  if (!displayName || !publicationTitle || !/^\d{1,20}$/.test(publicationNumber)) {
    ieeeJournalError.value = '请填写显示名、IEEE 期刊全称和仅包含数字的 publicationNumber'
    return
  }
  if (ieeeJournalPreferences.value.journals.some(journal => journal.publicationNumber === publicationNumber)) {
    ieeeJournalError.value = '该 publicationNumber 已存在'
    return
  }
  savingIeeeJournal.value = true
  ieeeJournalError.value = ''
  try {
    const journal = {
      id: ieeeJournalIdFrom(displayName, publicationNumber), displayName, publicationTitle, publicationNumber,
    }
    const response = await api.updateIeeeJournalBrowserPreferences({
      journals: [...ieeeJournalPreferences.value.journals, journal],
      defaultRankingKeywords: ieeeJournalPreferences.value.defaultRankingKeywords,
    })
    ieeeJournalPreferences.value = response.preferences
    selectedIeeeJournalId.value = journal.id
    localStorage.setItem('yarc_ieee_journal_id', journal.id)
    persistLibraryView({ kind: 'ieee_journal', id: journal.id })
    newIeeeJournal.value = { displayName: '', publicationTitle: '', publicationNumber: '' }
    showIeeeJournalDialog.value = false
  } catch (err) {
    ieeeJournalError.value = (err as Error).message || '添加 IEEE 期刊失败'
  } finally {
    savingIeeeJournal.value = false
  }
}

const openIeeeJournalContextMenu = (event: MouseEvent, journal: { id: string; displayName: string }) => {
  event.preventDefault()
  event.stopPropagation()
  const width = 180
  ieeeJournalContextMenu.value = {
    visible: true,
    x: Math.min(event.clientX, window.innerWidth - width - 8),
    y: event.clientY,
    id: journal.id,
    displayName: journal.displayName,
  }
}

const startEditingIeeeJournal = () => {
  const { id } = ieeeJournalContextMenu.value
  const journal = ieeeJournalPreferences.value.journals.find(item => item.id === id)
  ieeeJournalContextMenu.value.visible = false
  if (!journal) return
  editingIeeeJournalId.value = journal.id
  editingIeeeJournal.value = {
    displayName: journal.displayName,
    publicationTitle: journal.publicationTitle,
    publicationNumber: journal.publicationNumber,
  }
  ieeeJournalError.value = ''
  showEditIeeeJournalDialog.value = true
}

const saveIeeeJournalEdit = async () => {
  const id = editingIeeeJournalId.value
  const displayName = editingIeeeJournal.value.displayName.trim()
  const publicationTitle = editingIeeeJournal.value.publicationTitle.trim()
  const publicationNumber = editingIeeeJournal.value.publicationNumber.trim()
  if (!id || !displayName || !publicationTitle || !/^\d{1,20}$/.test(publicationNumber)) {
    ieeeJournalError.value = '请填写显示名、IEEE 期刊全称和仅包含数字的 publicationNumber'
    return
  }
  if (ieeeJournalPreferences.value.journals.some(journal => journal.id !== id && journal.publicationNumber === publicationNumber)) {
    ieeeJournalError.value = '该 publicationNumber 已存在'
    return
  }
  savingIeeeJournal.value = true
  ieeeJournalError.value = ''
  try {
    const response = await api.updateIeeeJournalBrowserPreferences({
      journals: ieeeJournalPreferences.value.journals.map(journal => journal.id === id
        ? { ...journal, displayName, publicationTitle, publicationNumber }
        : journal),
      defaultRankingKeywords: ieeeJournalPreferences.value.defaultRankingKeywords,
    })
    ieeeJournalPreferences.value = response.preferences
    showEditIeeeJournalDialog.value = false
  } catch (err) {
    ieeeJournalError.value = (err as Error).message || '更新 IEEE 期刊失败'
  } finally {
    savingIeeeJournal.value = false
  }
}

const deleteIeeeJournal = async () => {
  const { id, displayName } = ieeeJournalContextMenu.value
  ieeeJournalContextMenu.value.visible = false
  if (!id || !(await showConfirm(`删除 IEEE 期刊「${displayName}」？该操作不会删除已保存的论文。`, true))) return
  try {
    const journals = ieeeJournalPreferences.value.journals.filter(journal => journal.id !== id)
    const response = await api.updateIeeeJournalBrowserPreferences({
      journals,
      defaultRankingKeywords: ieeeJournalPreferences.value.defaultRankingKeywords,
    })
    ieeeJournalPreferences.value = response.preferences
    if (selectedIeeeJournalId.value === id) selectedIeeeJournalId.value = journals[0]?.id || ''
    if (selectedIeeeJournalId.value) {
      localStorage.setItem('yarc_ieee_journal_id', selectedIeeeJournalId.value)
      persistLibraryView({ kind: 'ieee_journal', id: selectedIeeeJournalId.value })
    } else {
      localStorage.removeItem('yarc_ieee_journal_id')
      persistLibraryView({ kind: 'category', id: null })
    }
    if (!selectedIeeeJournalId.value) setSidebarMode('library')
  } catch (err) {
    ieeeJournalError.value = (err as Error).message || '删除 IEEE 期刊失败'
  }
}

const openIeeeJournal = (id: string) => {
  selectedIeeeJournalId.value = id
  localStorage.setItem('yarc_ieee_journal_id', id)
  persistLibraryView({ kind: 'ieee_journal', id })
  selectedSearchCategory.value = null
  selectedCategory.value = null
  clearSelection()
  setSidebarMode('ieee')
}

const projectIdFromRoute = () => conversationProjectIdForRoute(
  route.name,
  typeof route.params.id === 'string' ? route.params.id : undefined,
)

// Workspace of the chat panel. It is chosen in the chat header and may differ
// from the visible page, so file references in messages must use it rather
// than the route.
const chatWorkspaceProjectId = () => chatStore.conversationWorkspaceProjectId

const navigateToWorkspace = async (projectId: string | null) => {
  const target = projectId
    ? router.resolve({ name: 'project-workspace', params: { id: projectId } }).fullPath
    : router.resolve({ name: 'files' }).fullPath
  if (route.fullPath !== target) {
    await router.push({ path: target, state: { preserveChatScope: true } })
    await nextTick()
  }
  sidebarMode.value = 'files'
  projectPanel.value = 'files'
  localStorage.setItem('yarc_sidebar_mode', 'files')
}

const setSidebarMode = (mode: 'library' | 'files' | 'settings' | 'ieee' | 'projects') => {
  sidebarMode.value = mode
  localStorage.setItem('yarc_sidebar_mode', mode)
  // Like the existing library category, the active IEEE workspace and
  // journal are restored from localStorage rather than encoded in the URL.
  const projectId = projectIdFromRoute()
  const target = mode === 'settings'
    ? { path: '/settings', query: { section: settingsSection.value } }
    : mode === 'projects'
      ? (route.name === 'project-workspace' && typeof route.params.id === 'string'
        ? { path: `/projects/${route.params.id}` }
        : route.name === 'project-settings' && typeof route.params.id === 'string'
          ? { path: `/projects/${route.params.id}/settings` }
          : { path: '/projects' })
      : mode === 'files' && projectId
        ? { name: 'project-workspace', params: { id: projectId } }
        : { path: mode === 'files' ? '/files' : '/' }
  if (route.fullPath !== router.resolve(target).fullPath) {
    router.replace(target).catch(() => {})
  }
  if (mode === 'files' && !filesLoading.value && (!workspaceFilesLoaded.value || workspaceFilesStale)) void loadWorkspaceFilesAndRestore()
  if (mode === 'ieee' && !ieeeJournalPreferences.value.journals.length && !ieeeJournalLoading.value) {
    void loadIeeeJournalPreferences()
  }
}

const prepareWorkspaceSwitch = async () => {
  if (currentLiveClient.value && selectedWorkspacePath.value === currentLiveClient.value.path) {
    snapshotCurrentWorkspaceTab()
    return true
  }

  if (!workspaceDirty.value) {
    snapshotCurrentWorkspaceTab()
    return true
  }

  if (prefs.workspaceAutoSaveOnSwitch) {
    await saveWorkspaceFile()
    if (workspaceDirty.value) return false
    snapshotCurrentWorkspaceTab()
    return true
  }

  const choice = await confirmChoice({
    title: '保存文件修改？',
    message: `「${selectedWorkspaceFile.value?.name || '当前文件'}」有未保存修改。切换前可以保存修改、放弃修改，或取消切换。`,
    cancelText: '取消切换',
    icon: 'alert',
    actions: [
      { label: '保存修改', value: 'save', variant: 'primary' },
      { label: '放弃修改', value: 'discard', variant: 'danger' },
    ],
  })
  if (choice === 'save') {
    await saveWorkspaceFile()
    if (workspaceDirty.value) return false
  } else if (choice === 'discard') {
    workspaceContent.value = workspaceSavedContent.value
  } else {
    return false
  }
  snapshotCurrentWorkspaceTab()
  return true
}

let workspaceSelectGeneration = 0
const selectWorkspaceFile = async (node: FileNode) => {
  // Folder clicks are handled by FileTree expansion only. Keep the current editor
  // (or the default empty page) unchanged instead of replacing it with a folder panel.
  if (node.type === 'directory') return

  if (selectedWorkspacePath.value && selectedWorkspacePath.value !== node.path && !(await prepareWorkspaceSwitch())) return
  if (selectedWorkspacePath.value && selectedWorkspacePath.value === node.path) snapshotCurrentWorkspaceTab()

  const nodeIsLatex = node.extension?.toLowerCase() === '.tex' || node.name.toLowerCase().endsWith('.tex')
  // Once a LaTeX build is open, keep the compiled entry/PDF mounted while
  // switching between source `.tex` files. SyncTeX may legitimately navigate
  // from main.tex to an included file, and unmounting the panel here would
  // discard the current build result before the target cursor is applied.
  const savedLatexSession = nodeIsLatex
    ? latexSessions.get(fileTabKey({ projectId: currentWorkspaceProjectId.value, path: node.path }))
    : undefined
  // Known entries keep their own build; unknown included .tex files inherit
  // the current one so SyncTeX can navigate without changing the build entry.
  const keepLatexBuild = nodeIsLatex && !!latexEntryPath.value && !savedLatexSession
  const latexSession = savedLatexSession

  selectedWorkspaceFile.value = node
  latexBuildVisible.value = keepLatexBuild || !!latexSession?.visible
  if (latexSession) {
    latexEntryPath.value = latexSession.entryPath
    latexEngine.value = latexSession.engine
    latexBuildId = latexSession.buildId
    latexResumeBuildId.value = latexSession.buildId
    latexBuildStartPending = false
  } else if (!keepLatexBuild) {
    latexEntryPath.value = ''
    latexBuildId = ''
    latexResumeBuildId.value = ''
    latexBuildStartPending = false
  }
  touchWorkspaceFile(node)
  localStorage.setItem(workspaceFileStorageKey.value, node.path)
  filesError.value = ''

  const existingTab = openWorkspaceTabs.value.find((tab) => tab.file.path === node.path && isWorkspaceFile(tab.file))
  markdownViewMode.value = existingTab?.markdownViewMode ?? 'edit'
  markdownScrollLine.value = existingTab?.markdownScrollLine ?? 1
  markdownSplitRatio.value = clampMarkdownSplitRatio(existingTab?.markdownSplitRatio ?? 50)
  markdownSplitEditorOnLeft.value = existingTab?.markdownSplitEditorOnLeft ?? defaultMarkdownSplitEditorOnLeft()
  htmlPreviewOpen.value = existingTab?.htmlPreviewOpen ?? false
  pendingMarkdownScroll.clear()

  if (node.type !== 'file' || !node.editable) {
    currentLiveClient.value = null
    if (existingTab) restoreWorkspaceTab(existingTab, node)
    else {
      clearWorkspaceEditor()
      snapshotCurrentWorkspaceTab()
    }
    return
  }

  // The editor keeps showing the previous document (suspended) until this
  // file's live client is ready, then swaps to its cached state in place.
  const generation = ++workspaceSelectGeneration
  workspaceContentLoading.value = true
  currentLiveClient.value = null
  try {
    const client = await liveFiles.open(node.path)
    // A newer selection owns the editor now; do not bind this client to it.
    if (generation !== workspaceSelectGeneration) return
    currentLiveClient.value = client
    workspaceContent.value = client.content.value
    workspaceSavedContent.value = client.content.value
    workspaceLanguage.value = client.language.value
    workspaceModified.value = client.modified.value
    workspaceContentLoading.value = false
    // Let the editor swap to this file before snapshotting the new tab;
    // otherwise the previous file's scroll position could leak into it.
    await nextTick()
    if (generation !== workspaceSelectGeneration) return
    snapshotCurrentWorkspaceTab()
  } catch (err) {
    if (generation !== workspaceSelectGeneration) return
    clearWorkspaceEditor()
    filesError.value = (err as Error).message || '读取文件失败'
  } finally {
    if (generation === workspaceSelectGeneration) {
      workspaceContentLoading.value = false
      // The editor restores its own exact scroll position; only a visible
      // Markdown preview still has to be brought to the remembered line.
      if (markdownPreviewVisible.value) void nextTick(() => restoreMarkdownScrollPosition(markdownScrollLine.value))
    }
  }
}

type WorkspaceFileTarget = { projectId: string | null; path: string }

// Ask the API which workspace owns a path written from the chat's workspace.
const resolveWorkspaceFileTarget = async (rawPath: string): Promise<WorkspaceFileTarget | null> => {
  try {
    const result = await api.resolveFileReference(rawPath, chatWorkspaceProjectId())
    if (!result.file) return null
    return result.file.scope === 'global'
      ? { projectId: null, path: result.file.path }
      : { projectId: result.file.projectId || chatWorkspaceProjectId(), path: result.file.path }
  } catch {
    return null
  }
}

// Markdown links only need a path that openWorkspaceFileReference accepts.
const resolveWorkspaceFileReference = async (rawPath: string): Promise<string | null> => {
  const target = await resolveWorkspaceFileTarget(rawPath)
  if (!target) return null
  if (target.projectId === chatWorkspaceProjectId()) return target.path
  if (!target.projectId) return `../../${target.path}`
  // Another research project: keep the reference, it is resolved again on open.
  return normalizeFileReferencePath(rawPath)
}

const openWorkspaceFileReference = async (rawPath: string) => {
  const referencePath = normalizeFileReferencePath(rawPath)
  if (isMobile.value) {
    mobileChat.value = false
    mobileSidebar.value = false
  } else {
    sidebarOpen.value = true
  }

  if (!referencePath) {
    filesError.value = '文件引用路径无效'
    return
  }

  const chatProjectId = chatWorkspaceProjectId()
  const isAbsoluteReference = referencePath.startsWith('/')
    || /^[A-Za-z]:\//.test(referencePath)
    || referencePath.startsWith('//')
  // Absolute paths and files of other research projects (../<directoryName>/
  // from a project chat, projects/<directoryName>/ from a global chat) are
  // resolved by the API to their owning workspace.
  const needsResolution = isAbsoluteReference
    || (referencePath.startsWith('../') && !referencePath.startsWith('../../'))
    || (!chatProjectId && referencePath.startsWith('projects/'))
  let target: WorkspaceFileTarget | null
  if (needsResolution) {
    target = await resolveWorkspaceFileTarget(referencePath)
    if (!target) {
      filesError.value = `文件不存在或不可访问：${rawPath}`
      return
    }
  } else {
    target = referencePath.startsWith('../../')
      ? { projectId: null, path: referencePath.slice('../../'.length) }
      : { projectId: chatProjectId, path: referencePath }
  }

  const { projectId, path } = target
  filesError.value = ''
  let loadingToken: symbol | null = null
  const showTreeLoading = () => {
    if (!loadingToken) loadingToken = beginWorkspaceFilesLoading()
  }

  try {
    // The API and live-file client derive their scope from the current URL.
    // Finish navigation before loading the tree so a project reference cannot
    // accidentally be requested from the global /files endpoint (or vice versa).
    await navigateToWorkspace(projectId)

    const currentScopeMatches = projectId
      ? isProjectWorkspace.value && projectWorkspaceId.value === projectId
      : !isProjectWorkspace.value
    if (selectedWorkspacePath.value === path && currentScopeMatches) return

    const needsInitialTreeLoad = !workspaceFiles.value.length || workspaceFilesStale
    if (needsInitialTreeLoad) showTreeLoading()
    if (needsInitialTreeLoad) await loadWorkspaceFiles(true)
    let node = await ensureWorkspaceNodeLoaded(path)
    if (!node && !needsInitialTreeLoad) {
      showTreeLoading()
      await loadWorkspaceFiles(true)
      node = await ensureWorkspaceNodeLoaded(path)
    }
    if (!node) {
      if (!filesError.value) filesError.value = `文件不存在或不可访问：${path}`
      return
    }
    if (node.type !== 'file') {
      filesError.value = `文件引用指向了目录：${path}`
      return
    }
    await selectWorkspaceFile(node)
  } catch (err) {
    filesError.value = (err as Error).message || `打开文件失败：${path}`
  } finally {
    if (loadingToken) finishWorkspaceFilesLoading(loadingToken)
  }
}

const saveWorkspaceFile = async () => {
  if (!selectedWorkspaceFile.value || !workspaceCanEdit.value || workspaceSaving.value) return
  const live = currentLiveClient.value
  const savedPath = selectedWorkspaceFile.value.path
  workspaceSaving.value = true
  filesError.value = ''
  try {
    if (live && live.path === selectedWorkspaceFile.value.path) {
      await live.flush()
      workspaceSavedContent.value = live.content.value
    } else if (workspaceDirty.value) {
      const contentToSave = workspaceContent.value
      await api.saveFileContent(selectedWorkspaceFile.value.path, contentToSave)
      workspaceSavedContent.value = contentToSave
    }
    snapshotCurrentWorkspaceTab()
    await refreshWorkspaceDirectory(workspaceParentPath(savedPath))
  } catch (err) {
    filesError.value = (err as Error).message || '保存失败'
  } finally {
    workspaceSaving.value = false
  }
}

const openLatexBuild = async () => {
  const file = selectedWorkspaceFile.value
  if (!file || !workspaceIsLatex.value) return
  if (workspaceIsOfflineCopy.value) {
    filesError.value = '当前处于离线模式，恢复连接后才能编译 LaTeX'
    return
  }

  const projectId = currentWorkspaceProjectId.value
  const cursor = workspaceEditorRef.value?.getCursorPosition()
  if (isProjectWorkspace.value) await projectsStore.fetchLatexTargets(projectWorkspaceId.value).catch(() => {})
  if (workspaceDirty.value) {
    await saveWorkspaceFile()
    if (workspaceDirty.value) return
  }
  if (currentWorkspaceProjectId.value !== projectId || selectedWorkspacePath.value !== file.path) return
  latexResumeBuildId.value = ''
  latexBuildId = ''
  latexEntryPath.value = file.path
  latexSourceLine.value = cursor?.line || 1
  latexSourceColumn.value = cursor?.column || 1
  filesError.value = ''
  latexBuildVisible.value = true
  await startLatexBuildWhenReady()
}

// The build panel is loaded on demand, so on first use it is not mounted yet
// when the build is requested; the build then starts as soon as it is.
const startLatexBuildWhenReady = async () => {
  void latexProjectIndex.refresh(0)
  await nextTick()
  const panel = latexBuildPanelRef.value
  latexBuildStartPending = !panel
  if (panel) void panel.startBuild()
}
watch(latexBuildPanelRef, (panel) => {
  if (!panel || !latexBuildStartPending) return
  latexBuildStartPending = false
  void panel.startBuild()
})

const onWorkspaceEditorCursor = (line: number, column: number) => {
  if (!workspaceIsLatex.value) return
  latexSourceLine.value = Math.max(1, Math.round(line))
  latexSourceColumn.value = Math.max(1, Math.round(column))
}

type LatexSourcePosition = { file: string; line?: number; column?: number }

const openLatexSourcePosition = async (position: LatexSourcePosition) => {
  // Jumping to the source needs the editor on screen.
  latexPdfOnly.value = false
  const entryPath = latexEntryPath.value
  const projectId = currentWorkspaceProjectId.value
  const buildId = latexBuildId
  const engine = latexEngine.value
  if (!entryPath) return
  // Project SyncTeX paths are relative to the Project root; global Files
  // SyncTeX paths are relative to the compiled entry directory.
  const targetPath = latexSourceWorkspacePath(position.file, { project: isProjectWorkspace.value, entryPath })
  if (!targetPath) {
    filesError.value = '编译结果中的源文件路径无效'
    return
  }
  try {
    filesError.value = ''
    const node = await ensureWorkspaceNodeLoaded(targetPath)
    if (!node || node.type !== 'file') {
      filesError.value = `源文件不存在：${targetPath}`
      return
    }
    if (currentWorkspaceProjectId.value !== projectId || latexEntryPath.value !== entryPath) return
    rememberLatexPreviewSession(latexSessions, {
      projectId, path: node.path, entryPath, buildId, engine, visible: true,
    })
    await selectWorkspaceFile(node)
    // Keep the compiled main entry independent from the source file opened by
    // SyncTeX. Selecting intro.tex must not turn it into a new build entry.
    latexEntryPath.value = entryPath
    await nextTick()
    latexBuildVisible.value = true
    workspaceEditorRef.value?.setCursorPosition(position.line || 1, position.column || 1)
  } catch (err) {
    filesError.value = (err as Error).message || '无法打开源文件'
  }
}

const rebuildLatex = async () => {
  if (!workspaceIsLatex.value || !latexBuildVisible.value || !workspaceCanCompileLatex.value) return
  const key = activeLatexPanelKey.value
  if (workspaceDirty.value) {
    await saveWorkspaceFile()
    if (workspaceDirty.value) return
  }
  if (activeLatexPanelKey.value !== key) return
  await startLatexBuildWhenReady()
}

const cancelLatexBuild = () => {
  void latexBuildPanelRef.value?.cancelBuild()
}

// Ctrl/⌘+Enter: compile now, showing the PDF if it was hidden (Ctrl+S only saves).
const recompileLatexFromShortcut = async () => {
  if (!workspaceIsLatex.value || !workspaceCanCompileLatex.value || latexBuildBusy.value) return
  if (!latexEntryPath.value) {
    await animateLayout(openLatexBuild)
    return
  }
  if (!latexBuildVisible.value) await animateLayout(() => { latexBuildVisible.value = true })
  await rebuildLatex()
}

// ── Completion across the LaTeX document's files ──
// Labels, citations and macros come from the folder of the document's main
// file: the Project's configured default target when its entry folder contains
// the open file (else another target that does), otherwise the compiled
// entry's folder, otherwise the file's own folder.
const latexTargetsProjectId = ref('')
watch([projectWorkspaceId, workspaceIsLatex], ([projectId, isLatex]) => {
  if (!projectId || !isLatex || latexTargetsProjectId.value === projectId) return
  projectsStore.fetchLatexTargets(projectId)
    .then(() => { if (projectWorkspaceId.value === projectId) latexTargetsProjectId.value = projectId })
    .catch(() => {})
}, { immediate: true })
const parentFolder = (path: string) => path.split('/').filter(Boolean).slice(0, -1).join('/')
const latexDocumentRoot = computed<string | null>(() => {
  const path = selectedWorkspacePath.value
  if (!workspaceIsLatex.value || !path) return null
  const inFolder = (folder: string) => !folder || path.startsWith(`${folder}/`)
  if (isProjectWorkspace.value && latexTargetsProjectId.value === projectWorkspaceId.value) {
    const folders = projectsStore.latexTargets.map((target) => ({
      folder: parentFolder(normalizeWorkspaceFilePath(target.entry)),
      isDefault: target.id === projectsStore.defaultLatexTarget,
    })).filter((item) => inFolder(item.folder))
    const chosen = folders.find((item) => item.isDefault)
      ?? folders.sort((a, b) => b.folder.length - a.folder.length)[0]
    if (chosen) return chosen.folder
  }
  return parentFolder(latexEntryPath.value || path)
})
const latexProjectIndex = useLatexProjectIndex({
  scope: computed(() => currentWorkspaceProjectId.value ?? 'global'),
  root: latexDocumentRoot,
  listFiles: async () => (await api.getFileIndex()).files || [],
  readFile: async (path) => (await api.getFileContent(path)).content,
})
// Opening a file picks up recent edits elsewhere (e.g. a .bib) without
// re-reading everything on every switch.
watch(selectedWorkspacePath, () => { if (workspaceIsLatex.value) void latexProjectIndex.refresh(5_000) })
const workspaceLatexSymbols = computed(() => (workspaceIsLatex.value
  ? latexProjectIndex.symbolsExcept(selectedWorkspacePath.value)
  : null))

// The active build's errors and warnings that belong to the open file.
const workspaceEditorDiagnostics = computed<EditorDiagnosticSet | null>(() => {
  if (!workspaceIsLatex.value) return null
  const panel = latexPanels.value.find((item) => item.key === activeLatexPanelKey.value)
  const set = panel?.diagnostics
  const path = selectedWorkspacePath.value
  if (!panel || !set?.buildId || !path) return null
  const project = isProjectWorkspace.value
  return {
    key: `${set.buildId}:${path}`,
    items: set.items
      .filter((item) => latexSourceWorkspacePath(item.file, { project, entryPath: panel.entryPath }) === path)
      .map(({ line, severity, message }) => ({ line, severity, message })),
  }
})

const locateLatexSource = () => {
  latexBuildPanelRef.value?.locateCurrentSource()
}

const onLatexBuildStatus = (panel: LatexPanel, status: LatexBuildStatus) => {
  panel.status = status
  if (status.buildId) panel.buildId = status.buildId
  // Background events belong to their captured workspace, never the route.
  for (const session of latexSessions.values()) {
    if (session.projectId === panel.projectId && session.entryPath === panel.entryPath && panel.buildId) {
      session.buildId = panel.buildId
      session.engine = panel.engine
    }
  }
  if (panel.key === activeLatexPanelKey.value) {
    latexBuildStatus.value = status
    if (panel.buildId) latexBuildId = panel.buildId
    if (selectedWorkspacePath.value) {
      rememberLatexPreviewSession(latexSessions, {
        projectId: panel.projectId, path: selectedWorkspacePath.value, entryPath: panel.entryPath,
        buildId: panel.buildId, engine: panel.engine, visible: latexBuildVisible.value,
      })
    }
  }
  persistLatexSessions()
}

const setLatexPanelInstance = (key: string, value: unknown) => {
  const panel = value as InstanceType<typeof LatexBuildPanel> | null
  if (panel) latexPanelInstances.set(key, panel)
  else latexPanelInstances.delete(key)
  if (key === activeLatexPanelKey.value) latexBuildPanelRef.value = panel
}

const toggleLatexBuild = async () => {
  if (latexBuildVisible.value) {
    latexBuildVisible.value = false
    return
  }
  if (latexEntryPath.value) {
    latexBuildVisible.value = true
    return
  }
  await openLatexBuild()
}

const resolveCurrentLiveConflict = async (strategy: 'use-live' | 'use-disk') => {
  const live = currentLiveClient.value
  if (!live) return
  const resolvedPath = live.path
  filesError.value = ''
  try {
    await live.resolveConflict(strategy)
    workspaceSavedContent.value = live.content.value
    snapshotCurrentWorkspaceTab()
    await refreshWorkspaceDirectory(workspaceParentPath(resolvedPath))
  } catch (err) {
    filesError.value = (err as Error).message || '冲突处理失败'
  }
}

const saveWorkspaceTab = async (tab: WorkspaceFileTab) => {
  if (tab.file.type !== 'file' || !tab.file.editable || tab.file.readonly) return true
  const live = liveFiles.get(tab.file.path)
  filesError.value = ''
  try {
    if (live) {
      await live.flush()
      tab.content = live.content.value
      tab.savedContent = live.content.value
    } else {
      if (tab.content === tab.savedContent) return true
      await api.saveFileContent(tab.file.path, tab.content)
      tab.savedContent = tab.content
    }
    return true
  } catch (err) {
    filesError.value = (err as Error).message || '保存失败'
    return false
  }
}

const openWorkspaceFileWithSystemApp = async (node: FileNode) => {
  if (node.type !== 'file') return
  workspaceOpeningSystem.value = true
  filesError.value = ''
  try {
    await api.openFileWithSystemApp(node.path)
  } catch (err) {
    filesError.value = (err as Error).message || '无法使用系统应用打开文件'
  } finally {
    workspaceOpeningSystem.value = false
  }
}

const closeWorkspaceTab = async (path: string) => {
  if (selectedWorkspacePath.value === path) snapshotCurrentWorkspaceTab()

  const isCurrent = selectedWorkspacePath.value === path
  const tab = openWorkspaceTabs.value.find((item) => item.file.path === path)
  const file = (isCurrent ? selectedWorkspaceFile.value : null)
    || tab?.file
    || currentScopeRecentFiles.value.find((item) => item.path === path)
  const live = liveFiles.get(path)
  const isDirty = live ? (live.dirty.value || live.saving.value || live.conflict.value) : (isCurrent ? workspaceDirty.value : !!tab && tab.content !== tab.savedContent)

  if (live?.conflict.value) {
    const choice = await confirmChoice({
      title: '关闭冲突文件？',
      message: `「${file?.name || '当前文件'}」存在外部修改或未同步草稿。关闭后不会自动覆盖服务端版本。`,
      cancelText: '取消关闭',
      icon: 'alert',
      actions: [
        { label: '保留编辑器版本并保存', value: 'save', variant: 'primary' },
        { label: '直接关闭', value: 'discard', variant: 'danger' },
      ],
    })
    if (choice === 'save') {
      await live.resolveConflict('use-live').catch((err) => { filesError.value = (err as Error).message || '冲突处理失败' })
      if (live.conflict.value) return
    } else if (choice !== 'discard') return
  } else if (live && (live.dirty.value || live.saving.value)) {
    await live.flush().catch(() => {})
  } else if (isDirty) {
    if (prefs.workspaceAutoSaveOnSwitch) {
      if (isCurrent) {
        await saveWorkspaceFile()
        if (workspaceDirty.value) return
      } else if (tab && !(await saveWorkspaceTab(tab))) {
        return
      }
    } else {
      const choice = await confirmChoice({
        title: '关闭文件？',
        message: `「${file?.name || '当前文件'}」有未保存修改。关闭前可以保存修改、放弃修改，或取消关闭。`,
        cancelText: '取消关闭',
        icon: 'alert',
        actions: [
          { label: '保存修改', value: 'save', variant: 'primary' },
          { label: '放弃修改', value: 'discard', variant: 'danger' },
        ],
      })
      if (choice === 'save') {
        if (isCurrent) {
          await saveWorkspaceFile()
          if (workspaceDirty.value) return
        } else if (tab && !(await saveWorkspaceTab(tab))) {
          return
        }
      } else if (choice !== 'discard') {
        return
      }
    }
  }

  await liveFiles.release(path)

  // Choose the next tab while the closing one still has its place in the
  // strip. Without a previously used tab, stay within this workspace.
  const tabKey = fileTabKey({ projectId: currentWorkspaceProjectId.value, path })
  latexSessions.delete(tabKey)
  persistLatexSessions()
  latexPanels.value = latexPanels.value.filter(panel =>
    [...latexSessions.values()].some(session => session.projectId === panel.projectId && session.entryPath === panel.entryPath))
  const wasActiveTab = activeTabKey.value === tabKey
  const nextTabKey = wasActiveTab ? tabAfterClosing(tabKey, currentScopeFileTabKeys.value) : null

  recentWorkspaceFiles.value = recentWorkspaceFiles.value.filter((item) => !isCurrentWorkspaceFile(item) || item.path !== path)
  openWorkspaceTabs.value = openWorkspaceTabs.value.filter((item) => item.file.path !== path)
  persistRecentWorkspaceFiles()

  if (!isCurrent) return

  // The current file has been removed from the workspace tab list. Clear the
  // active selection before selecting a fallback tab; otherwise selectWorkspaceFile
  // will run the normal switch preparation and snapshot the just-closed file back
  // into openWorkspaceTabs.
  selectedWorkspaceFile.value = null
  localStorage.removeItem(workspaceFileStorageKey.value)
  clearWorkspaceEditor()

  if (nextTabKey) {
    await selectWorkbenchTab(nextTabKey)
    return
  }
  if (wasActiveTab) return
  // Closed while another view is shown: keep a file ready for the file view.
  const nextTab = [...openWorkspaceTabs.value].filter((tab) => isWorkspaceFile(tab.file)).sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)[0]
  if (nextTab) {
    const node = findWorkspaceNode(workspaceFiles.value, nextTab.file.path) || nextTab.file
    await selectWorkspaceFile(node)
  }
}

const formatWorkspaceSize = (size?: number) => {
  if (size === undefined) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

const downloadWorkspaceFile = (node: FileNode) => {
  if (node.type !== 'file') return
  const a = document.createElement('a')
  a.href = api.getFileDownloadUrl(node.path)
  a.download = node.name
  document.body.appendChild(a)
  a.click()
  a.remove()
}

// Write pending live edits under `path` to disk before it is renamed or moved;
// closing those clients afterwards must not drop unsaved text.
const flushLiveFilesUnder = async (path: string) => {
  for (const client of Array.from(liveFiles.clients.values())) {
    if (client.path !== path && !client.path.startsWith(`${path}/`)) continue
    if (client.offline.value) continue
    if (client.dirty.value || client.saving.value) await client.flush().catch(() => undefined)
    if (client.conflict.value || client.dirty.value) return false
  }
  return true
}

// Shared by rename and move. The open file follows its new path only when it
// was the renamed/moved item or inside it; otherwise the editor stays put.
const relocateWorkspaceNode = async (node: FileNode, targetPath: string, failureMessage: string) => {
  const selectedBefore = selectedWorkspacePath.value
  const selectedInside = selectedBefore === node.path || selectedBefore.startsWith(`${node.path}/`)
  if (selectedInside && workspaceDirty.value && !(await prepareWorkspaceSwitch())) return
  if (!(await flushLiveFilesUnder(node.path))) {
    filesError.value = '请先保存或处理该位置下文件的冲突，再重命名或移动'
    return
  }

  filesError.value = ''
  try {
    const sourceParentPath = workspaceParentPath(node.path)
    const targetParentPath = workspaceParentPath(targetPath)
    const res = await api.renamePath(node.path, targetPath)
    removeRecentWorkspacePath(node.path)
    await refreshWorkspaceDirectory(sourceParentPath)
    if (targetParentPath !== sourceParentPath) await refreshWorkspaceDirectory(targetParentPath)
    if (!selectedInside) return

    const nextSelectedPath = selectedBefore === node.path
      ? res.file.path
      : joinWorkspacePath(res.file.path, selectedBefore.slice(node.path.length + 1))
    const movedSelectedNode = await ensureWorkspaceNodeLoaded(nextSelectedPath)
    selectedWorkspaceFile.value = null
    localStorage.removeItem(workspaceFileStorageKey.value)
    clearWorkspaceEditor()
    if (movedSelectedNode) await selectWorkspaceFile(movedSelectedNode)
    else filesError.value = `文件已移动，但未能重新打开：${nextSelectedPath}`
  } catch (err) {
    filesError.value = (err as Error).message || failureMessage
  }
}

const renameWorkspaceNode = async (node: FileNode, newName?: string) => {
  if (node.readonly) return
  const name = newName ?? window.prompt('新的名称', node.name)?.trim()
  if (!name || name === node.name) return
  if (/[\\/]/.test(name)) {
    filesError.value = '名称不能包含 / 或 \\；移动位置请拖动到目标文件夹'
    return
  }
  await relocateWorkspaceNode(node, joinWorkspacePath(workspaceParentPath(node.path), name), '重命名失败')
}

const handleTreeRename = (node: FileNode, newName: string) => {
  void renameWorkspaceNode(node, newName)
}

const workspaceRootDropActive = ref(false)

const isWorkspaceFileNodeDragTarget = (event: DragEvent) =>
  !!(event.target as HTMLElement | null)?.closest('.file-node')

const readDraggedWorkspaceNode = (event: DragEvent): FileNode | null => {
  const raw = event.dataTransfer?.getData('application/x-yarc-file-node')
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as FileNode
    return parsed?.path && parsed?.name && parsed?.type ? parsed : null
  } catch {
    return null
  }
}

const isExternalWorkspaceFileDrag = (event: DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files')
const getDroppedWorkspaceFiles = (event: DragEvent) => Array.from(event.dataTransfer?.files || [])

const handleWorkspaceRootDragOver = (event: DragEvent) => {
  if (isWorkspaceFileNodeDragTarget(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = isExternalWorkspaceFileDrag(event) ? 'copy' : 'move'
  workspaceRootDropActive.value = true
}

const handleWorkspaceRootDragLeave = (event: DragEvent) => {
  if ((event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) return
  workspaceRootDropActive.value = false
}

const handleWorkspaceRootDrop = (event: DragEvent) => {
  if (isWorkspaceFileNodeDragTarget(event)) return
  event.preventDefault()
  workspaceRootDropActive.value = false

  const files = getDroppedWorkspaceFiles(event)
  if (files.length) {
    void uploadWorkspaceFiles(files, '')
    return
  }

  const node = readDraggedWorkspaceNode(event)
  if (node) void moveWorkspaceNode(node, '')
}

const moveWorkspaceNode = async (node: FileNode, targetDirPath: string) => {
  if (node.readonly) return

  const targetDir = targetDirPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (isPapersWorkspacePath(targetDir)) {
    filesError.value = 'papers/ 是受保护目录，不能在文件管理器中修改'
    return
  }
  if (node.type === 'directory' && (targetDir === node.path || targetDir.startsWith(`${node.path}/`))) {
    filesError.value = '不能把文件夹移动到自身或其子文件夹中'
    return
  }

  const targetPath = joinWorkspacePath(targetDir, node.name)
  if (!targetPath || targetPath === node.path) return
  await relocateWorkspaceNode(node, targetPath, '移动失败')
}

const deleteWorkspaceNode = async (node: FileNode) => {
  if (node.readonly) return
  const label = node.type === 'directory' ? '文件夹' : '文件'
  if (!(await confirm({
    title: `删除${label}`,
    message: `「${node.name}」将被永久删除，此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
    icon: 'trash',
  }))) return
  filesError.value = ''
  try {
    await api.deletePath(node.path)
    removeWorkspacePathLocally(node.path)
  } catch (err) {
    filesError.value = (err as Error).message || '删除失败'
  }
}

// Context menu actions
const fileCtxNewFolder = () => {
  const parentPath = fileContextCreateParentPath()
  closeFileContextMenu()
  startCreate(parentPath, 'directory')
}

const fileCtxNewFile = () => {
  const parentPath = fileContextCreateParentPath()
  closeFileContextMenu()
  startCreate(parentPath, 'file')
}

const fileCtxUpload = () => {
  const parentPath = fileContextCreateParentPath()
  closeFileContextMenu()
  openWorkspaceUploadPicker(parentPath)
}

const fileCtxRename = () => {
  const node = fileContextMenu.value.node
  closeFileContextMenu()
  if (!node || node.readonly) return
  // Trigger inline rename via FileTree ref
  fileTreeRef.value?.startRename(node)
}

const fileCtxDelete = () => {
  const node = fileContextMenu.value.node
  closeFileContextMenu()
  if (!node) return
  void deleteWorkspaceNode(node)
}

const fileCtxDownload = () => {
  const node = fileContextMenu.value.node
  closeFileContextMenu()
  if (!node) return
  downloadWorkspaceFile(node)
}

watch(
  () => [route.name, String(route.params.id || '')] as const,
  ([name, projectId], previous) => {
    const [previousName, previousProjectId] = previous || []
    const isProjectWorkspaceRoute = name === 'project-workspace' || name === 'project-settings'
    const wasProjectWorkspaceRoute = previousName === 'project-workspace' || previousName === 'project-settings'
    const enteringProjectWorkspace = isProjectWorkspaceRoute
      && (!wasProjectWorkspaceRoute || previousProjectId !== projectId)
    const leavingProjectWorkspace = wasProjectWorkspaceRoute
      && (!isProjectWorkspaceRoute || previousProjectId !== projectId)
    if (enteringProjectWorkspace || leavingProjectWorkspace) resetWorkspaceScope()

    // Explicit project entry selects its chat; navigation to open a file (even
    // in another project) keeps the current chat and its unsent draft.
    const preserveChatScope = window.history.state?.preserveChatScope === true
    const routeProjectId = conversationProjectIdForRoute(name, projectId)
    const previousRouteProjectId = previous
      ? conversationProjectIdForRoute(previousName, previousProjectId)
      : undefined
    if (previousRouteProjectId === undefined) {
      void chatStore.setConversationScope(preserveChatScope ? chatStore.conversationScope : routeProjectId ?? chatStore.conversationScope)
    } else if (routeProjectId && routeProjectId !== previousRouteProjectId && !preserveChatScope) {
      void chatStore.setConversationScope(routeProjectId)
    }

    if (isProjectWorkspaceRoute) {
      projectResource.value = null
      if (enteringProjectWorkspace) projectPanel.value = 'files'
      sidebarMode.value = 'files'
      localStorage.setItem('yarc_sidebar_mode', 'files')
      if (!projectsStore.loading && projectsStore.currentProject?.id !== projectId) {
        void projectsStore.fetchProject(projectId).catch(() => {})
      }
      void projectsStore.fetchLatexTargets(projectId).catch(() => {})
      if (!projectsStore.projects.length && !projectsStore.loading) void projectsStore.fetchProjects().catch(() => {})
      if (!filesLoading.value && (!workspaceFilesLoaded.value || workspaceFilesStale)) void loadWorkspaceFilesAndRestore()
    } else if (name === 'projects') {
      projectResource.value = null
      setSidebarMode('projects')
    } else if (name === 'files') setSidebarMode('files')
    else if (name === 'settings') setSidebarMode('settings')
    else if (name === 'home') {
      setSidebarMode(readPersistedLibraryView()?.kind === 'ieee_journal' ? 'ieee' : 'library')
    }
  },
  { immediate: true },
)

watch(() => route.query.section, (section) => {
  if (typeof section === 'string') {
    settingsSection.value = settingsSections.some(item => item.id === section) ? section : 'general'
  }
}, { immediate: true })


// Sort options with localStorage persistence
const sortOptions: { field: string; label: string }[] = [
  { field: 'createdAt', label: '添加时间' },
  { field: 'year', label: '论文年份' },
  { field: 'title', label: '标题' },
  { field: 'authors', label: '作者' },
  { field: 'journal', label: '期刊/会议' },
  { field: 'ccf', label: 'CCF 排名' },
  { field: 'sci', label: 'SCI 分区' },
]

const savedSort = localStorage.getItem('yarc_sort')
const sortBy = ref<SortOption[]>(savedSort ? JSON.parse(savedSort) : [{ field: 'createdAt', direction: 'desc' }])
const ccfFilter = ref(localStorage.getItem('yarc_ccf_filter') || 'all')
const sciFilter = ref(localStorage.getItem('yarc_sci_filter') || 'all')

watch(sortBy, (val) => {
  localStorage.setItem('yarc_sort', JSON.stringify(val))
}, { deep: true })
watch(ccfFilter, (val) => localStorage.setItem('yarc_ccf_filter', val))
watch(sciFilter, (val) => localStorage.setItem('yarc_sci_filter', val))

const categories = ref<any[]>([])
// Load expanded categories from localStorage
const loadExpandedCategories = (): Record<string, boolean> => {
  try {
    const saved = localStorage.getItem('yarc_expanded_categories')
    return saved ? JSON.parse(saved) : {}
  } catch {
    return {}
  }
}
const expandedCategories = ref<Record<string, boolean>>(loadExpandedCategories())
const contextMenu = ref<{ visible: boolean; x: number; y: number; categoryId: string; categoryName: string; isBlank: boolean; isChild: boolean }>({ visible: false, x: 0, y: 0, categoryId: '', categoryName: '', isBlank: false, isChild: false })
const renamingCategoryId = ref<string | null>(null)
const renamingValue = ref('')
const addingToParentId = ref<string | null>('__hidden') // '__hidden' = hidden, null = adding top-level, string = adding child of that id
const addingCategoryName = ref('')
const paperContextMenu = ref<{ visible: boolean; x: number; y: number; paperId: string; paperTitle: string }>({ visible: false, x: 0, y: 0, paperId: '', paperTitle: '' })
const searchCategoryContextMenu = ref<{ visible: boolean; x: number; y: number; categoryId: string; categoryName: string }>({ visible: false, x: 0, y: 0, categoryId: '', categoryName: '' })
const searchPaperContextMenu = ref<{ visible: boolean; x: number; y: number; paperId: string; paperTitle: string }>({ visible: false, x: 0, y: 0, paperId: '', paperTitle: '' })
const paperCategoryPicker = ref(false)
const paperDetails = ref<any>(null)
const flyoutPos = ref({ x: 0, y: 0 })
const flyoutHovered = ref(false)
const subFlyoutCategoryId = ref<string | null>(null)
const subFlyoutPos = ref({ x: 0, y: 0 })
let closePickerTimer: ReturnType<typeof setTimeout> | null = null
const notesDraft = ref('')
const editingNoteId = ref<string | null>(null)
const editingNoteContent = ref('')

// Search related state
const showSaveToCategory = ref(false)
const papersToSave = ref<any[]>([])
const showImportToLibrary = ref(false)
const importDialogVisited = ref(false)
// Closing the modal must not tear down its import-job polling fallback.
watch(showImportToLibrary, open => { if (open) importDialogVisited.value = true })
const papersToImport = ref<any[]>([])
const searchCategories = ref<any[]>([])
const selectedSearchCategory = ref<string | null>(initialLibraryView?.kind === 'search_category' ? initialLibraryView.id : null)
const searchCategoryPapers = ref<any[]>([])
const loadingSearchPapers = ref(initialLibraryView?.kind === 'search_category')
const showSearchPaperDetail = ref(false)
const selectedSearchPaper = ref<any>(null)
const showPaperDetailsModal = ref(false)
const showReparseDialog = ref(false)
const reparseInfo = ref<ReparsePaperInfo | null>(null)
const reparseInfoLoading = ref(false)
const reparseSubmitting = ref(false)
const reparseError = ref('')
const selectedReparseActions = ref<Set<ReparseAction>>(new Set(['mineru', 'embedding', 'metadata', 'abstract']))
const pendingSearchPage = ref<number | null>(null)
const expandedAbstracts = ref<Set<string>>(new Set())
const isSearchCategoryView = computed(() => !!selectedSearchCategory.value)

const activePaperId = computed(() => route.name === 'paper-detail' && typeof route.params.id === 'string' ? route.params.id : '')
const hasPaper = computed(() => !!activePaperId.value)
type ReaderTab = {
  paper: Paper
  lastAccessedAt: number
  temporaryPdfUrl?: string
  temporaryPdfId?: string
  temporaryPdfPath?: string
  temporaryPdfStatus?: 'parsing' | 'ready' | 'failed'
  temporaryPdfError?: string
}

const readerTabs = ref<ReaderTab[]>([])
const readerLoadError = ref<{ paperId: string; message: string } | null>(null)
const temporaryPdfPollTimers = new Map<string, number>()
const readerTabLimit = computed(() => (isMobile.value ? 4 : 6))
const activeReaderTab = computed(() => readerTabs.value.find((tab) => tab.paper.id === activePaperId.value) || null)
const isTemporaryReader = computed(() => !!activeReaderTab.value?.temporaryPdfUrl)
const activePaper = computed(() => {
  const id = activePaperId.value
  if (!id) return null
  if (paperStore.currentPaper?.id === id) return paperStore.currentPaper
  return readerTabs.value.find((tab) => tab.paper.id === id)?.paper || null
})
// Resource visible in the main view, with the workspace that owns file paths
// (null = shared data root).
const visibleChatResource = computed<VisibleChatResource | null>(() => {
  if (hasPaper.value && activePaper.value && !isTemporaryReader.value) {
    return { resource: { type: 'paper', paperId: activePaper.value.id, title: activePaper.value.title }, projectId: null }
  }
  if (isTemporaryReader.value && activeReaderTab.value?.temporaryPdfStatus === 'ready' && activeReaderTab.value.temporaryPdfPath) {
    // Temporary PDF Markdown is stored relative to the shared data root.
    return {
      resource: { type: 'file', path: activeReaderTab.value.temporaryPdfPath, name: `${activeReaderTab.value.paper.title}.md` },
      projectId: null,
      temporaryPaper: true,
    }
  }
  if (!hasPaper.value && sidebarMode.value === 'files' && selectedWorkspaceFile.value?.type === 'file') {
    return {
      resource: { type: 'file', path: selectedWorkspaceFile.value.path, name: selectedWorkspaceFile.value.name },
      projectId: currentWorkspaceProjectId.value,
    }
  }
  if (isProjectMode.value && projectResource.value) return { resource: projectResource.value, projectId: projectWorkspaceId.value || null }
  return null
})
const currentChatResourceNotice = computed(() => {
  if (isProjectWorkspace.value && !selectedWorkspaceFile.value) return '请先在项目文件中选择一个文件'
  if (isProjectMode.value && !projectResource.value && !isProjectWorkspace.value) return '请先在 Project Files 中选择一个文件'
  if (!isTemporaryReader.value || !activeReaderTab.value) return ''
  if (activeReaderTab.value.temporaryPdfStatus === 'failed') {
    return `临时 PDF 解析失败：${activeReaderTab.value.temporaryPdfError || '未知错误'}`
  }
  if (activeReaderTab.value.temporaryPdfStatus !== 'ready') return '临时 PDF 正在通过 MinerU 解析，完成后可使用 @current'
  return ''
})

const projectHistoryCompareLanguage = (path: string) => {
  if (path === selectedWorkspacePath.value && workspaceLanguage.value) return workspaceLanguage.value
  const extension = path.toLowerCase().split('.').pop() || ''
  if (extension === 'ts' || extension === 'tsx') return 'typescript'
  if (extension === 'js' || extension === 'jsx' || extension === 'mjs' || extension === 'cjs') return 'javascript'
  if (extension === 'json' || extension === 'jsonl') return 'json'
  if (extension === 'md' || extension === 'markdown') return 'markdown'
  if (extension === 'py') return 'python'
  if (extension === 'css' || extension === 'scss') return 'css'
  if (extension === 'html') return 'html'
  if (extension === 'xml') return 'xml'
  if (extension === 'yaml' || extension === 'yml') return 'yaml'
  if (extension === 'sql') return 'sql'
  if (extension === 'vue') return 'vue'
  return 'plaintext'
}

const projectHistoryCompareFileChanged = (file: ProjectHistoryCompareFile) => file.sourceContent !== file.currentContent
const projectHistoryCompareFileExpanded = (file: ProjectHistoryCompareFile) => projectHistoryCompareExpanded.value.has(file.revisionId)
const toggleProjectHistoryCompareFile = (revisionId: string) => {
  const next = new Set(projectHistoryCompareExpanded.value)
  if (next.has(revisionId)) next.delete(revisionId)
  else next.add(revisionId)
  projectHistoryCompareExpanded.value = next
}

const openProjectHistoryCompare = async (request: ProjectHistoryCompareRequest) => {
  if (!isProjectWorkspace.value) return

  const requestId = ++projectHistoryCompareRequestId
  projectHistoryCompareLoading.value = true
  projectHistoryCompareError.value = ''
  projectHistoryCompare.value = null
  try {
    // Checkpoints are stored as a sparse journal. Fetch the effective state at
    // the checkpoint so unchanged files inherited from earlier revisions are
    // included in this project-level comparison as well.
    const checkpoint = request.kind === 'checkpoint'
      ? (await requestJson<{ checkpoint: ProjectHistoryCheckpoint }>(`/api/projects/${encodeURIComponent(projectWorkspaceId.value)}/history/checkpoints/${encodeURIComponent(request.checkpoint.id)}`)).checkpoint
      : null
    const revisions: Array<ProjectHistoryRevision & { checkpoint?: ProjectHistoryCheckpoint }> = request.kind === 'revision'
      ? [request.revision]
      : (checkpoint?.snapshotRevisions || checkpoint?.revisions || request.checkpoint.revisions || [])
    if (!revisions.length) throw new Error('这个检查点没有可比较的文件版本。')

    const files = await Promise.all(revisions.map(async revision => {
      const historical = await requestJson<{ content: string | null }>(`/api/projects/${encodeURIComponent(projectWorkspaceId.value)}/history/revisions/${encodeURIComponent(revision.id)}`)
      let currentContent: string | null = null
      if (revision.path === selectedWorkspacePath.value && selectedWorkspaceFile.value?.editable && !workspaceContentLoading.value) {
        currentContent = workspaceContent.value
      } else {
        try {
          const current = await requestJson<{ content: string }>(`/api/projects/${encodeURIComponent(projectWorkspaceId.value)}/files/content?path=${encodeURIComponent(revision.path)}`)
          currentContent = current.content
        } catch {
          // The current file may have been deleted; an empty right side is a valid diff.
        }
      }
      return {
        path: revision.path,
        revisionId: revision.id,
        sourceLabel: request.kind === 'checkpoint'
          ? (request.checkpoint.label || request.checkpoint.kind)
          : (revision.checkpoint?.label || revision.checkpoint?.kind || '版本历史'),
        sourceContent: historical.content,
        currentContent,
      }
    }))
    if (requestId !== projectHistoryCompareRequestId) return
    projectHistoryCompareExpanded.value = new Set(files.filter(projectHistoryCompareFileChanged).map(file => file.revisionId))
    projectHistoryCompare.value = {
      kind: request.kind,
      title: request.kind === 'checkpoint'
        ? `写作检查点 · ${request.checkpoint.label || request.checkpoint.kind}`
        : `版本历史 · ${request.revision.path}`,
      files,
    }
  } catch (error) {
    if (requestId === projectHistoryCompareRequestId) projectHistoryCompareError.value = (error as Error).message || '无法加载历史差异'
  } finally {
    if (requestId === projectHistoryCompareRequestId) projectHistoryCompareLoading.value = false
  }
}
const closeProjectHistoryCompare = () => {
  projectHistoryCompareRequestId++
  projectHistoryCompare.value = null
  projectHistoryCompareExpanded.value = new Set()
  projectHistoryCompareError.value = ''
  projectHistoryCompareLoading.value = false
}

const switchingWorkspaceTab = ref(false)
const closeWorkspaceEntry = async (file: WorkspaceRecentFile) => {
  if (switchingWorkspaceTab.value) return
  if (isCurrentWorkspaceFile(file)) return closeWorkspaceTab(file.path)
  recentWorkspaceFiles.value = recentWorkspaceFiles.value.filter(item => workspaceFileKey(item) !== workspaceFileKey(file))
  persistRecentWorkspaceFiles()
}

const switchWorkspaceTab = async (file: WorkspaceRecentFile) => {
  if (switchingWorkspaceTab.value) return
  switchingWorkspaceTab.value = true
  try {
    const scopeChanged = !isCurrentWorkspaceFile(file)
    if (selectedWorkspaceFile.value && !(await prepareWorkspaceSwitch())) return
    if (scopeChanged) {
      // Flush before the route watcher releases the old scope's live clients.
      for (const client of liveFiles.clients.values()) {
        await client.flush()
        if (client.conflict.value || client.dirty.value) {
          filesError.value = '请先保存或处理当前工作区的文件冲突，再切换工作区'
          return
        }
      }
    }
    const target = file.projectId
      ? { name: 'project-workspace', params: { id: file.projectId } }
      : { path: '/files' }
    const targetPath = router.resolve(target).path
    if (route.path !== targetPath) await router.push({ ...target, state: { preserveChatScope: true } })
    await nextTick()
    if (route.path !== targetPath) return
    sidebarMode.value = 'files'
    projectPanel.value = 'files'
    if (scopeChanged || !workspaceFiles.value.length || workspaceFilesStale) await loadWorkspaceFiles()
    if (route.path !== targetPath) return
    if (filesError.value) return
    const node = await ensureWorkspaceNodeLoaded(file.path)
    if (route.path !== targetPath) return
    if (node?.type === 'file') {
      if (selectedWorkspacePath.value !== node.path) await selectWorkspaceFile(node)
    } else {
      filesError.value = `文件不存在或已被移动：${workspaceFileProjectName(file)} / ${file.path}`
    }
  } catch (err) {
    filesError.value = (err as Error).message || '切换工作区文件失败'
  } finally {
    switchingWorkspaceTab.value = false
  }
}
const uncategorizedCount = computed(() => paperStore.papers.filter((paper) => !paper.categoryId).length)
const categoryNameById = computed(() => new Map(categories.value.map((cat) => [cat.id, cat.name])))
const cleanAbstract = (abstract?: string | null) =>
  abstract?.replace(/^\s*(?:abstract|摘要)?\s*[\-–—:：]+\s*/i, '').trim() || ''

const isAbstractExpanded = (paperId: string) => expandedAbstracts.value.has(paperId)

const toggleAbstract = (e: Event, paperId: string) => {
  e.stopPropagation()
  const next = new Set(expandedAbstracts.value)
  if (next.has(paperId)) next.delete(paperId)
  else next.add(paperId)
  expandedAbstracts.value = next
}

// Category tree helpers
interface CategoryNode {
  id: string; name: string; color: string; parentId: string | null
  paperCount: number; children: CategoryNode[]
}

const treeCategories = computed(() => {
  const map = new Map<string, CategoryNode>()
  const roots: CategoryNode[] = []
  for (const cat of categories.value) {
    map.set(cat.id, {
      id: cat.id, name: cat.name, color: cat.color || '#a1a1aa',
      parentId: cat.parentId ?? null, paperCount: cat._count?.papers || 0,
      children: [],
    })
  }
  for (const node of map.values()) {
    if (node.parentId && map.has(node.parentId)) map.get(node.parentId)!.children.push(node)
    else roots.push(node)
  }
  return roots
})

const categoryDescendantIds = (id: string): string[] => {
  const result: string[] = [id]
  const stack = [id]
  while (stack.length) {
    const current = stack.pop()!
    for (const cat of categories.value) {
      if (cat.parentId === current && !result.includes(cat.id)) {
        result.push(cat.id)
        stack.push(cat.id)
      }
    }
  }
  return result
}

const toggleCategoryExpand = (id: string) => {
  expandedCategories.value[id] = !expandedCategories.value[id]
  // Persist to localStorage
  localStorage.setItem('yarc_expanded_categories', JSON.stringify(expandedCategories.value))
}

const selectCategory = (id: string | null) => {
  if (sidebarMode.value === 'ieee') setSidebarMode('library')
  selectedSearchCategory.value = null
  selectedCategory.value = id
  if (id === null) {
    // “全部文献” should mean the complete library, not merely all categories
    // while stale ranking filters continue hiding otherwise valid papers.
    ccfFilter.value = 'all'
    sciFilter.value = 'all'
  }
  clearSelection()
  localStorage.setItem('yarc_category', id || '')
  persistLibraryView({ kind: 'category', id })
  // Category changes also act as an explicit refresh. This recovers cleanly if
  // a background import completed while its SSE event was missed or delayed.
  // Filter the already-loaded library immediately. Coalesce rapid category
  // clicks rather than rebuilding the entire list after every network response.
  refreshLibrarySoon()
}

const getPaperRankings = (paper: any): { ccf: string | null; sci: string | null } => ({
  ccf: paper.rankings?.ccf || paper.ranking?.ccf || null,
  sci: paper.rankings?.sci || paper.ranking?.sci || null,
})

const ccfRankValue = (rank?: string | null) => {
  if (rank === 'CCF-A') return 1
  if (rank === 'CCF-B') return 2
  if (rank === 'CCF-C') return 3
  return 99
}

const sciRankValue = (rank?: string | null) => {
  if (rank === 'Q1') return 1
  if (rank === 'Q2') return 2
  if (rank === 'Q3') return 3
  if (rank === 'Q4') return 4
  return 99
}

const matchesRankingFilters = (paper: any) => {
  const ranks = getPaperRankings(paper)
  const ccfOk = ccfFilter.value === 'all'
    || (ccfFilter.value === 'none' ? !ranks.ccf : ranks.ccf === ccfFilter.value)
  const sciOk = sciFilter.value === 'all'
    || (sciFilter.value === 'none' ? !ranks.sci : ranks.sci === sciFilter.value)
  return ccfOk && sciOk
}

const comparePaperSort = (a: any, b: any, field: string) => {
  if (field === 'createdAt') {
    const dateA = new Date(a.createdAt || a.savedAt || 0).getTime()
    const dateB = new Date(b.createdAt || b.savedAt || 0).getTime()
    return dateA - dateB
  }
  if (field === 'year') return (a.year || 0) - (b.year || 0)
  if (field === 'title') return String(a.title || '').localeCompare(String(b.title || ''))
  if (field === 'authors') {
    const authorA = a.authors?.[0] || ''
    const authorB = b.authors?.[0] || ''
    return authorA.localeCompare(authorB)
  }
  if (field === 'journal') {
    const journalA = a.journal || a.venue || ''
    const journalB = b.journal || b.venue || ''
    return journalA.localeCompare(journalB)
  }
  if (field === 'ccf') return ccfRankValue(getPaperRankings(b).ccf) - ccfRankValue(getPaperRankings(a).ccf)
  if (field === 'sci') return sciRankValue(getPaperRankings(b).sci) - sciRankValue(getPaperRankings(a).sci)
  return 0
}

const sortPaperList = <T extends any>(list: T[]): T[] => {
  if (sortBy.value.length === 0) return list
  return [...list].sort((a, b) => {
    for (const sort of sortBy.value) {
      const comparison = comparePaperSort(a, b, sort.field)
      if (comparison !== 0) return sort.direction === 'asc' ? comparison : -comparison
    }
    return 0
  })
}

const filteredPapers = computed(() => {
  // If viewing search category, show search category papers
  if (selectedSearchCategory.value) {
    const q = query.value.trim().toLowerCase()
    let list = searchCategoryPapers.value

    if (q) {
      list = list.filter((paper) =>
        paper.title.toLowerCase().includes(q) ||
        paper.authors?.some((author: string) => author.toLowerCase().includes(q)) ||
        (paper.year ? String(paper.year).includes(q) : false)
      )
    }

    list = list.filter(matchesRankingFilters)

    return sortPaperList(list)
  }

  // Otherwise show library papers
  let list = paperStore.papers
  if (selectedCategory.value === '__uncategorized') list = list.filter((paper) => !paper.categoryId)
  else if (selectedCategory.value) {
    const ids = new Set(categoryDescendantIds(selectedCategory.value))
    list = list.filter((paper) => paper.categoryId && ids.has(paper.categoryId))
  }

  const q = query.value.trim().toLowerCase()
  if (q) {
    list = list.filter((paper) =>
      paper.title.toLowerCase().includes(q) ||
      paper.authors.some((author) => author.toLowerCase().includes(q)) ||
      paper.tags.some((tag) => tag.toLowerCase().includes(q)) ||
      (paper.year ? String(paper.year).includes(q) : false)
    )
  }

  list = list.filter(matchesRankingFilters)

  return sortPaperList(list)
})

const sortedNotes = computed(() => [...noteStore.notes].sort((a, b) => {
  const pageA = a.pageNumber ?? Number.MAX_SAFE_INTEGER
  const pageB = b.pageNumber ?? Number.MAX_SAFE_INTEGER
  if (pageA !== pageB) return pageA - pageB
  return new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime()
}))

const statusMap: Record<string, string> = {
  pending: '待处理',
  processing: '解析中',
  completed: '已完成',
  failed: '失败',
}

// Library rows only flag papers whose processing is unfinished or failed;
// the task chip in the tab strip reports completion of the current round.
const paperProcessingBadges = computed(() => {
  const badges = new Map<string, PaperProcessingBadge>()
  for (const paper of paperStore.papers) {
    const badge = processingBadgeFor(paper)
    if (badge) badges.set(paper.id, badge)
  }
  return badges
})

const currentCategoryLabel = computed(() => {
  if (selectedSearchCategory.value) {
    const cat = searchCategories.value.find(c => c.id === selectedSearchCategory.value)
    return cat?.name || '搜索收藏'
  }
  if (selectedCategory.value === '__uncategorized') return '未分类'
  if (!selectedCategory.value) return '全部文献'
  return categoryNameById.value.get(selectedCategory.value) || '分类'
})

const clearTemporaryPdfPoll = (paperId: string) => {
  const timer = temporaryPdfPollTimers.get(paperId)
  if (timer !== undefined) window.clearTimeout(timer)
  temporaryPdfPollTimers.delete(paperId)
}

const cleanupTemporaryReaderTab = (tab: ReaderTab) => {
  clearTemporaryPdfPoll(tab.paper.id)
  if (tab.temporaryPdfId) void api.deleteTemporaryPdf(tab.temporaryPdfId).catch(() => {})
}

const applyTemporaryPdfDocument = (paperId: string, document: { id: string; status: 'parsing' | 'ready' | 'failed'; path?: string; error?: string }) => {
  const tab = readerTabs.value.find(item => item.paper.id === paperId)
  if (!tab) return false
  tab.temporaryPdfId = document.id
  tab.temporaryPdfStatus = document.status
  tab.temporaryPdfPath = document.path
  tab.temporaryPdfError = document.error
  return true
}

const pollTemporaryPdf = (paperId: string, documentId: string) => {
  clearTemporaryPdfPoll(paperId)
  const timer = window.setTimeout(async () => {
    temporaryPdfPollTimers.delete(paperId)
    if (!readerTabs.value.some(tab => tab.paper.id === paperId)) return
    try {
      const response = await api.getTemporaryPdf(documentId)
      if (!applyTemporaryPdfDocument(paperId, response.document)) return
      if (response.document.status === 'parsing') pollTemporaryPdf(paperId, documentId)
    } catch (err) {
      const tab = readerTabs.value.find(item => item.paper.id === paperId)
      if (tab) {
        tab.temporaryPdfStatus = 'failed'
        tab.temporaryPdfError = (err as Error).message || '无法读取临时 PDF 解析状态'
      }
    }
  }, 1500)
  temporaryPdfPollTimers.set(paperId, timer)
}

const startTemporaryPdfParse = async (paperId: string, sourceUrl: string, title: string) => {
  try {
    const response = await api.createTemporaryPdf(sourceUrl, title)
    if (!applyTemporaryPdfDocument(paperId, response.document)) {
      void api.deleteTemporaryPdf(response.document.id).catch(() => {})
      return
    }
    if (response.document.status === 'parsing') pollTemporaryPdf(paperId, response.document.id)
  } catch (err) {
    const tab = readerTabs.value.find(item => item.paper.id === paperId)
    if (tab) {
      tab.temporaryPdfStatus = 'failed'
      tab.temporaryPdfError = (err as Error).message || '无法启动临时 PDF 解析'
    }
  }
}

const touchReaderTab = (paper: Paper) => {
  const now = Date.now()
  const existing = readerTabs.value.find((tab) => tab.paper.id === paper.id)
  if (existing) {
    existing.paper = { ...existing.paper, ...paper }
    existing.lastAccessedAt = now
  } else {
    readerTabs.value.push({ paper, lastAccessedAt: now })
  }

  while (readerTabs.value.length > readerTabLimit.value) {
    const candidates = readerTabs.value.filter((tab) => tab.paper.id !== paper.id)
    const evict = candidates.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)[0]
    if (!evict) break
    cleanupTemporaryReaderTab(evict)
    readerTabs.value = readerTabs.value.filter((tab) => tab.paper.id !== evict.paper.id)
  }
}

const switchReaderTab = async (paperId: string) => {
  if (!hasPaper.value && sidebarMode.value === 'files' && selectedWorkspaceFile.value && !(await prepareWorkspaceSwitch())) return
  const tab = readerTabs.value.find((item) => item.paper.id === paperId)
  if (tab) tab.lastAccessedAt = Date.now()
  await router.push(`/paper/${paperId}`)
}

const closeReaderTab = (paperId: string) => {
  const idx = readerTabs.value.findIndex((tab) => tab.paper.id === paperId)
  if (idx < 0) return
  const tabKey = paperTabKey(paperId)
  const wasActive = activeTabKey.value === tabKey
  // Without a previously used tab, fall back to a neighbouring paper or the library.
  const nextTabKey = wasActive ? tabAfterClosing(tabKey, paperWorkbenchTabs.value.map(tab => tab.key)) : null
  cleanupTemporaryReaderTab(readerTabs.value[idx])
  readerTabs.value.splice(idx, 1)
  if (!wasActive) return
  if (nextTabKey) void selectWorkbenchTab(nextTabKey)
  else void router.push('/')
}

// ── Workbench tabs ───────────────────────────────────────────────────────────
// One strip above the main view: the library and open papers on the left,
// workspace files on the right. Papers and files keep their own state
// (readerTabs / recent workspace files); the strip only presents them.

const LIBRARY_TAB_STORAGE_KEY = 'yarc_library_tab_open'
const FILE_TAB_ORDER_STORAGE_KEY = 'yarc_workbench_file_tab_order'

// Project list and project settings replace the workbench; no tab is active there.
const workbenchViewVisible = computed(() => route.name !== 'projects' && route.name !== 'project-settings')
const libraryViewVisible = computed(() => workbenchViewVisible.value && !hasPaper.value
  && (sidebarMode.value === 'library' || sidebarMode.value === 'ieee'))
const fileViewVisible = computed(() => workbenchViewVisible.value && !hasPaper.value && sidebarMode.value === 'files')

// ── Global icon rail (desktop) ──
// One left panel at a time: each rail item is a view plus its panel; clicking
// the active item collapses / expands the panel (same as Ctrl+B).
const railActive = computed<RailItemId>(() => activeRailItem({
  routeName: String(route.name || ''),
  sidebarMode: sidebarMode.value,
  projectPanel: projectPanel.value,
  isProjectWorkspace: isProjectWorkspace.value,
  readingPaper: hasPaper.value && !isTemporaryReader.value,
}))
const railItems = computed<AppRailItem[]>(() => {
  const items: AppRailItem[] = [
    // One search entry for files and papers (the palette defaults to files).
    {
      id: 'quick-open',
      label: '搜索',
      icon: 'search',
      group: 'main',
      title: headerMerged.value ? '搜索：文件（Ctrl+P）/ 论文（Ctrl+K，或输入 ?）' : '快速打开文件（Ctrl+P）',
      action: true,
    },
    { id: 'library', label: '文献库', icon: 'library', group: 'main', title: hasPaper.value ? '文献库（返回文献列表）' : '文献库' },
  ]
  if (hasPaper.value && !isTemporaryReader.value) items.push({ id: 'notes', label: '笔记', icon: 'notes', group: 'main', title: '当前文献的笔记' })
  items.push(
    { id: 'files', label: '文件', icon: 'files', group: 'main', title: '通用文件区' },
    { id: 'projects', label: '项目', icon: 'projects', group: 'main', title: isProjectWorkspace.value ? '科研项目列表' : '科研项目' },
  )
  if (isProjectWorkspace.value) {
    items.push(
      { id: 'project-files', label: '文件树', icon: 'tree', group: 'sub', title: '项目文件树' },
      { id: 'project-git', label: 'Git', icon: 'git', group: 'sub', title: '项目 Git' },
      { id: 'project-history', label: '历史', icon: 'history', group: 'sub', title: '写作历史' },
    )
  }
  if (headerMerged.value) {
    items.push(
      { id: 'upload', label: '上传 PDF', icon: 'upload', group: 'bottom', action: true },
      {
        id: 'theme',
        label: theme.mode === 'light' ? '暗色模式' : '浅色模式',
        icon: theme.mode === 'light' ? 'moon' : 'sun',
        group: 'bottom',
        action: true,
      },
    )
  }
  // The left chat is a panel next to the rail. Otherwise the chat toggle
  // stays at the top right (tab strip), where the chat's own close button is.
  if (chatForm.value === 'left') items.push({ id: 'chat', label: 'AI 对话', icon: 'chat', group: 'bottom', title: 'AI 对话（Ctrl+Alt+B）' })
  items.push({ id: 'settings', label: '设置', icon: 'settings', group: 'bottom' })
  return items
})
const railSubLabel = computed(() => isProjectWorkspace.value ? (projectsStore.currentProject?.name || '项目') : '')

// Desktop can fold the top bar into the rail (brand, upload, theme, chat) and
// the tab strip (search). An installed PWA in Window Controls Overlay mode
// keeps it: there the top bar is the draggable title bar.
const WCO_QUERY = '(display-mode: window-controls-overlay)'
const windowControlsOverlay = ref(window.matchMedia?.(WCO_QUERY).matches ?? false)
const onWindowControlsOverlayChange = (event: MediaQueryListEvent) => { windowControlsOverlay.value = event.matches }
const headerMerged = computed(() => !isMobile.value && prefs.headerMerged && !windowControlsOverlay.value)
const topSearchRef = ref<{ focus: (text?: string) => void } | null>(null)
const taskStatusSlot = ref<HTMLElement | null>(null)
const toggleThemeAnimated = () => animateLayout(() => theme.toggleMode(), 'theme')

// ── Chat form ──
// Writing (a LaTeX / Markdown file in the file view) and everything else keep
// their own chat form and open state. Both start docked and open; choosing
// e.g. a floating chat for writing (or closing it there) is remembered for
// that context only.
const chatContext = computed<ChatContext>(() => chatContextFor({ fileViewVisible: fileViewVisible.value, proseFile: workspaceIsProse.value }))
const chatOpenByContext = ref<Record<ChatContext, boolean>>({ default: true, writing: true })
const chatOpen = computed({
  get: () => chatOpenByContext.value[chatContext.value],
  set: (open: boolean) => { chatOpenByContext.value = { ...chatOpenByContext.value, [chatContext.value]: open } },
})
const chatForm = computed<ChatForm>(() => effectiveChatForm(
  chatContext.value === 'writing' ? prefs.chatFormWriting : prefs.chatFormDefault,
  prefs.chatLeftDockEnabled,
))
const setChatForm = (form: ChatForm) => animateLayout(() => {
  if (chatContext.value === 'writing') prefs.chatFormWriting = form
  else prefs.chatFormDefault = form
  chatOpen.value = true
}, 'chat')
const toggleSidebarPanel = () => animateLayout(() => { sidebarOpen.value = !sidebarOpen.value }, 'sidebar')
const toggleChatPanel = () => animateLayout(() => { chatOpen.value = !chatOpen.value }, 'chat')
const closeChatPanel = () => animateLayout(() => { chatOpen.value = false }, 'chat')
const chatFormOptions = computed(() => [
  { form: 'docked' as const, label: '停靠右侧', title: '固定在右侧，占用工作区宽度' },
  { form: 'floating' as const, label: '浮动', title: '浮在右侧上方，不改变编辑器和 PDF 的宽度' },
  ...(prefs.chatLeftDockEnabled ? [{ form: 'left' as const, label: '左侧（实验）', title: '与左侧栏共用位置，打开时收起侧栏' }] : []),
])
const chatContextLabel = computed(() => chatContext.value === 'writing' ? '写作（LaTeX / Markdown）' : '阅读与其他页面')
// Only the docked column takes width from the workbench.
const chatPanelWidth = computed(() => (chatOpen.value && chatForm.value !== 'floating' ? chatWidth.value : 0))
// The left dock shares the slot with the side panel: one at a time.
watch([chatOpen, chatForm], ([open, form]) => {
  if (open && form === 'left' && !isMobile.value) sidebarOpen.value = false
})
watch(sidebarOpen, (open) => {
  if (open && chatForm.value === 'left' && chatOpen.value) chatOpen.value = false
})
const chatFormMenuOpen = ref(false)
// Opening the chat by hand ends focus mode without restoring.
watch(chatOpen, (open) => {
  if (open && focusMode.value) {
    focusMode.value = false
    focusModeRestore = null
  }
})

// With the left chat open, the rail marks the chat instead of the hidden panel.
const railDisplayActive = computed(() => (chatForm.value === 'left' && chatOpen.value ? 'chat' : railActive.value))
const railPanelOpen = computed(() => (railDisplayActive.value === 'chat' ? true : sidebarOpen.value))

const onRailSelect = (id: string) => {
  if (id === 'quick-open') {
    void openQuickOpen()
    return
  }
  if (id === 'upload') {
    openUpload()
    return
  }
  if (id === 'theme') {
    void toggleThemeAnimated()
    return
  }
  if (id === 'chat') {
    void toggleChatPanel()
    return
  }
  // While a paper is open, 文献库 / 文件 lead back to their view instead of
  // only toggling the panel.
  const leavesReader = hasPaper.value && (id === 'library' || id === 'files')
  if (id === railActive.value && !leavesReader) {
    void toggleSidebarPanel()
    return
  }
  void animateLayout(async () => {
    sidebarOpen.value = true
    // Route watchers derive the sidebar mode (and its persistence) from these.
    if (id === 'library') await router.push('/')
    else if (id === 'files') await router.push('/files')
    else if (id === 'projects') await router.push('/projects')
    else if (id === 'settings') await router.push({ path: '/settings', query: { section: settingsSection.value } })
    else if (id === 'project-files' || id === 'project-git' || id === 'project-history') {
      const panel = id.slice('project-'.length) as 'files' | 'git' | 'history'
      if (panel !== 'history') closeProjectHistoryCompare()
      projectPanel.value = panel
    }
  }, 'view')
}

// Each panel keeps its own width (the file trees share one).
const sidebarWidths = parseSidebarWidths(localStorage.getItem(SIDEBAR_WIDTHS_STORAGE_KEY))
const currentSidebarWidthKey = computed(() => sidebarWidthKey(railActive.value))
const applySidebarPanelWidth = () => {
  const legacy = Number.parseInt(localStorage.getItem('yarc-sidebar-width') || '', 10)
  const width = sidebarWidths[currentSidebarWidthKey.value] ?? (Number.isFinite(legacy) ? legacy : 300)
  sidebarWidth.value = clampPanelWidth(width, SIDEBAR_MIN_WIDTH)
}
watch(currentSidebarWidthKey, applySidebarPanelWidth)
const rememberSidebarPanelWidth = () => {
  sidebarWidths[currentSidebarWidthKey.value] = sidebarWidth.value
  try { localStorage.setItem(SIDEBAR_WIDTHS_STORAGE_KEY, JSON.stringify(sidebarWidths)) } catch { /* optional */ }
}

// Mount PDFs outside the selected-file branch so text/file/workspace switches
// do not destroy their document, scroll position, zoom or rendered pages.
const workspacePdfReaders = ref<CachedPdfReader[]>([])
watch([workspacePdfDocumentId, workspacePdfUrl, () => recentWorkspaceFiles.value], () => {
  const current = workspaceIsPdf.value ? {
    key: fileTabKey({ projectId: currentWorkspaceProjectId.value, path: selectedWorkspacePath.value }),
    documentId: workspacePdfDocumentId.value,
    sourceUrl: workspacePdfUrl.value,
    title: selectedWorkspaceFile.value?.name || 'PDF',
  } : null
  workspacePdfReaders.value = retainPdfReader(workspacePdfReaders.value, current,
    new Set(recentWorkspaceFiles.value.map(fileTabKey)), WORKSPACE_PREVIEW_RETAIN_LIMIT)
})

watch(activeLatexPanelKey, (key) => {
  let panel = latexPanels.value.find(item => item.key === key)
  if (key && !panel) {
    panel = {
      key, projectId: currentWorkspaceProjectId.value, entryPath: latexEntryPath.value,
      buildId: latexResumeBuildId.value, engine: latexEngine.value, targetId: latexCompileTargetId.value,
      status: { active: false, loading: false, completed: false, synctexAvailable: false },
    }
    latexPanels.value.push(panel)
    // Keep the pool bounded; evict idle readers before running compilations.
    while (latexPanels.value.length > WORKSPACE_PREVIEW_RETAIN_LIMIT) {
      const index = latexPanels.value.findIndex(item => item.key !== key && !item.status.active && !item.status.loading)
      if (index < 0) break
      latexPanels.value.splice(index, 1)
    }
  }
  latexBuildStatus.value = panel?.status || { active: false, loading: false, completed: false, synctexAvailable: false }
  latexBuildPanelRef.value = latexPanelInstances.get(key) || null
})
watch(latexEngine, (engine) => {
  const panel = latexPanels.value.find(item => item.key === activeLatexPanelKey.value)
  if (panel) panel.engine = engine
})
watch(latexBuildVisible, () => {
  if (workspaceIsLatex.value && latexEntryPath.value) snapshotCurrentWorkspaceTab()
})

// The library becomes a tab once it has been opened and stays until closed.
const libraryTabOpen = ref(localStorage.getItem(LIBRARY_TAB_STORAGE_KEY) === '1')
const setLibraryTabOpen = (open: boolean) => {
  libraryTabOpen.value = open
  try { localStorage.setItem(LIBRARY_TAB_STORAGE_KEY, open ? '1' : '0') } catch { /* Storage is optional. */ }
}
watch(libraryViewVisible, (visible) => {
  if (visible && !libraryTabOpen.value) setLibraryTabOpen(true)
}, { immediate: true })

const activeTabKey = computed(() => {
  if (!workbenchViewVisible.value) return ''
  if (hasPaper.value) return paperTabKey(activePaperId.value)
  if (libraryViewVisible.value) return LIBRARY_TAB_KEY
  if (fileViewVisible.value && isWorkspaceFile(selectedWorkspaceFile.value)) {
    return fileTabKey({ projectId: currentWorkspaceProjectId.value, path: selectedWorkspaceFile.value.path })
  }
  return ''
})

// The recent-file list is ordered by last use; tabs must stay where they are.
const fileTabOrder = ref(parseTabOrder(localStorage.getItem(FILE_TAB_ORDER_STORAGE_KEY)))
watch(workspaceSwitcherItems, (files) => {
  const order = stableTabOrder(fileTabOrder.value, files.map(fileTabKey))
  if (order === fileTabOrder.value) return
  fileTabOrder.value = order
  try { localStorage.setItem(FILE_TAB_ORDER_STORAGE_KEY, JSON.stringify(order)) } catch { /* Storage is optional. */ }
}, { immediate: true })
const workspaceTabFiles = computed(() => {
  const position = new Map(fileTabOrder.value.map((key, index) => [key, index]))
  const rank = (file: WorkspaceRecentFile) => position.get(fileTabKey(file)) ?? Number.MAX_SAFE_INTEGER
  return [...workspaceSwitcherItems.value].sort((a, b) => rank(a) - rank(b))
})
const currentScopeFileTabKeys = computed(() => workspaceTabFiles.value.filter(isCurrentWorkspaceFile).map(fileTabKey))

const workspaceTabStatus = (file: WorkspaceRecentFile): Pick<WorkbenchTab, 'status' | 'statusTitle'> => {
  // Unsaved state is only known for files of the workspace that is loaded.
  if (!isCurrentWorkspaceFile(file)) return {}
  const isCurrent = file.path === selectedWorkspacePath.value
  const live = isCurrent ? currentLiveClient.value : liveFiles.get(file.path)
  if (live?.conflict.value) return { status: 'conflict', statusTitle: '有外部修改冲突' }
  const snapshot = openWorkspaceTabs.value.find(tab => tab.file.path === file.path)
  const dirty = isCurrent
    ? workspaceDirty.value
    : live ? live.dirty.value || live.saving.value : !!snapshot && snapshot.content !== snapshot.savedContent
  if (!dirty) return {}
  return { status: 'dirty', statusTitle: live?.saving.value ? '同步保存中' : live ? '等待同步' : '有未保存修改' }
}

const paperWorkbenchTabs = computed<WorkbenchTab[]>(() => {
  const tabs: WorkbenchTab[] = readerTabs.value.map(tab => ({
    key: paperTabKey(tab.paper.id),
    kind: 'paper',
    title: tab.paper.title,
    tooltip: tab.paper.title,
    active: activeTabKey.value === paperTabKey(tab.paper.id),
  }))
  if (libraryTabOpen.value) {
    tabs.unshift({
      key: LIBRARY_TAB_KEY,
      kind: 'library',
      title: '文献库',
      tooltip: sidebarMode.value === 'ieee' ? '文献库 · 期刊浏览' : `文献库 · ${currentCategoryLabel.value}`,
      active: activeTabKey.value === LIBRARY_TAB_KEY,
    })
  }
  return tabs
})
const fileWorkbenchTabs = computed<WorkbenchTab[]>(() => {
  const files = workspaceTabFiles.value
  const hints = fileTabHints(files)
  return files.map((file) => {
    const key = fileTabKey(file)
    return {
      key,
      kind: 'file',
      title: file.name,
      tooltip: `${workspaceFileProjectName(file)} / ${file.path}`,
      // Project files carry a one-letter badge; the full name is in the tooltip.
      badge: file.projectId ? projectBadge(workspaceFileProjectName(file)) : undefined,
      hint: hints.get(key),
      active: activeTabKey.value === key,
      ...workspaceTabStatus(file),
    }
  })
})
// The library alone has nothing to switch to, so it does not get a strip.
const workbenchTabsVisible = computed(() => readerTabs.value.length > 0 || fileWorkbenchTabs.value.length > 0)

// Most recently shown tabs, used to return to the previous one after a close.
let tabHistory: string[] = []
watch(activeTabKey, (key) => {
  if (key) tabHistory = rememberActiveTab(tabHistory, key)
}, { immediate: true })
const tabAfterClosing = (key: string, fallbackKeys: string[]) => pickTabAfterClose(
  tabHistory,
  [...paperWorkbenchTabs.value, ...fileWorkbenchTabs.value].map(tab => tab.key),
  key,
  fallbackKeys,
)

const openLibraryTab = async () => {
  if (fileViewVisible.value && selectedWorkspaceFile.value && !(await prepareWorkspaceSwitch())) return
  await router.push('/')
}

const selectWorkbenchTab = async (key: string) => {
  if (key === activeTabKey.value) return
  if (key === LIBRARY_TAB_KEY) return openLibraryTab()
  const reader = readerTabs.value.find(tab => paperTabKey(tab.paper.id) === key)
  if (reader) return switchReaderTab(reader.paper.id)
  const file = workspaceSwitcherItems.value.find(item => fileTabKey(item) === key)
  if (file) await switchWorkspaceTab(file)
}

// Switching between the library, a paper and a file changes the whole view:
// crossfade it. Tabs of the same kind switch instantly.
const workbenchTabKind = (key: string) => {
  if (key === LIBRARY_TAB_KEY) return 'library'
  return readerTabs.value.some(tab => paperTabKey(tab.paper.id) === key) ? 'paper' : 'file'
}
const onWorkbenchTabSelect = (key: string) => {
  if (key !== activeTabKey.value && (!activeTabKey.value || workbenchTabKind(key) !== workbenchTabKind(activeTabKey.value))) {
    return animateLayout(() => selectWorkbenchTab(key), 'tab')
  }
  return selectWorkbenchTab(key)
}

const closeLibraryTab = async () => {
  if (activeTabKey.value !== LIBRARY_TAB_KEY) {
    setLibraryTabOpen(false)
    return
  }
  // Prefer a paper or a file of the workspace on screen over another project.
  const nearbyKeys = [...paperWorkbenchTabs.value.map(tab => tab.key), ...currentScopeFileTabKeys.value]
  const nextTabKey = tabAfterClosing(LIBRARY_TAB_KEY, nearbyKeys)
    ?? fileWorkbenchTabs.value[0]?.key
  if (!nextTabKey) return
  setLibraryTabOpen(false)
  await selectWorkbenchTab(nextTabKey)
  // The library is still on screen if the other tab could not be shown.
  if (libraryViewVisible.value) setLibraryTabOpen(true)
}

const closeWorkbenchTab = (key: string) => {
  if (key === LIBRARY_TAB_KEY) return void closeLibraryTab()
  const reader = readerTabs.value.find(tab => paperTabKey(tab.paper.id) === key)
  if (reader) return closeReaderTab(reader.paper.id)
  const file = workspaceSwitcherItems.value.find(item => fileTabKey(item) === key)
  if (file) void closeWorkspaceEntry(file)
}

// Editor actions shown at the right end of the tab strip for the active file.
const workspaceToolbarFile = computed(() => fileViewVisible.value && selectedWorkspaceFile.value?.type === 'file'
  ? selectedWorkspaceFile.value
  : null)
const workspaceFileSize = computed(() => formatWorkspaceSize(selectedWorkspaceFile.value?.size))
// Shown in the editor status bar; files without an editor only show their size.
const workspaceFileInfo = computed(() => [workspaceLanguage.value, workspaceFileSize.value].filter(Boolean).join(' · '))
const latexBuildBusy = computed(() => latexBuildStatus.value.active || latexBuildStatus.value.loading)
const markdownViewModes: Array<{ mode: MarkdownViewMode; icon: 'edit' | 'preview' | 'split' | 'live'; label: string; title: string }> = [
  { mode: 'edit', icon: 'edit', label: '编辑', title: '编辑' },
  { mode: 'preview', icon: 'preview', label: '预览', title: '预览' },
  { mode: 'split', icon: 'split', label: '双栏', title: '双栏：编辑与预览并排' },
  { mode: 'live', icon: 'live', label: '即时（实验）', title: '即时（实验）：点击内容块显示源码，移开光标后恢复渲染；HTML 块等复杂内容保留源码' },
]

// ── Responsive ───────────────────────────────────────────────────────────────

const onResize = () => {
  isMobile.value = window.innerWidth < 768
  sidebarWidth.value = clampPanelWidth(sidebarWidth.value, SIDEBAR_MIN_WIDTH)
  chatWidth.value = clampPanelWidth(chatWidth.value, CHAT_MIN_WIDTH)
  if (!isMobile.value) {
    mobileSidebar.value = false
    mobileChat.value = false
  }
}

const isSaveShortcut = (event: KeyboardEvent) =>
  (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's'

const isFindShortcut = (event: KeyboardEvent) =>
  (event.key === 'f' || event.key === 'F') && (event.ctrlKey || event.metaKey) && !event.altKey
const isReplaceShortcut = (event: KeyboardEvent) =>
  (event.key === 'h' || event.key === 'H') && (event.ctrlKey || event.metaKey) && !event.altKey

// ── Quick open (Ctrl+P) ──
const quickOpenVisible = ref(false)
const quickOpenLoading = ref(false)
const quickOpenIndex = shallowRef<{ scope: string; paths: string[] }>({ scope: '', paths: [] })
let quickOpenRequest = 0
const quickOpenScope = computed(() => (currentWorkspaceProjectId.value ? `project:${currentWorkspaceProjectId.value}` : 'global'))
const quickOpenScopeLabel = computed(() => (isProjectWorkspace.value
  ? projectsStore.currentProject?.name || '科研项目'
  : '通用文件'))
// Most recently used first, without the file already on screen, so Ctrl+P
// then Enter goes back to the previous file.
const quickOpenRecent = computed<QuickOpenItem[]>(() => workspaceSwitcherItems.value
  .filter(file => fileTabKey(file) !== activeTabKey.value)
  .map(file => ({
    key: fileTabKey(file),
    path: file.path,
    name: file.name,
    scope: isCurrentWorkspaceFile(file) ? undefined : workspaceFileProjectName(file),
    recent: true,
  })))
const quickOpenFiles = computed<QuickOpenItem[]>(() => {
  if (quickOpenIndex.value.scope !== quickOpenScope.value) return []
  const projectId = currentWorkspaceProjectId.value
  return quickOpenIndex.value.paths.map(path => ({
    key: fileTabKey({ projectId, path }),
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
  }))
})

// One palette: files (Ctrl+P, default) and, with the top bar folded away,
// papers (Ctrl+K or "?" in the field).
const quickOpenMode = ref<QuickOpenMode>('files')
const openQuickOpen = async (mode: QuickOpenMode = 'files') => {
  const target = mode === 'papers' && !headerMerged.value ? 'files' : mode
  const wasOpen = quickOpenVisible.value
  quickOpenMode.value = target
  quickOpenVisible.value = true
  if (target === 'papers') {
    await nextTick()
    topSearchRef.value?.focus()
    return
  }
  if (!wasOpen) await refreshFileIndex()
}
const onQuickOpenPaperQuery = async (text: string) => {
  await nextTick()
  topSearchRef.value?.focus(text)
}
// Opening a result or a save / import dialog leaves the palette; the paper
// results stay for the next Ctrl+K.
const leavePaletteFor = (action: () => unknown) => {
  quickOpenVisible.value = false
  void action()
}
// The handlers are declared further down; resolve them when called.
const onPaperSearchSelect = (paper: Parameters<typeof handleSearchSelect>[0]) => leavePaletteFor(() => handleSearchSelect(paper))
const onPaperSearchSave = (papers: Parameters<typeof handleSearchSave>[0]) => leavePaletteFor(() => handleSearchSave(papers))
const onPaperSearchImport = (papers: Parameters<typeof handleSearchImportPdf>[0]) => leavePaletteFor(() => handleSearchImportPdf(papers))
const onPaperSearchRead = (paper: Parameters<typeof openTemporaryPdf>[0]) => leavePaletteFor(() => openTemporaryPdf(paper))

// Shared by quick open and the file panel filter.
const refreshFileIndex = async () => {
  const scope = quickOpenScope.value
  const request = ++quickOpenRequest
  // Reuse this workspace's last index immediately and refresh it quietly.
  quickOpenLoading.value = quickOpenIndex.value.scope !== scope
  try {
    const res = await api.getFileIndex()
    if (request === quickOpenRequest && scope === quickOpenScope.value) {
      quickOpenIndex.value = { scope, paths: (res.files || []).filter((path): path is string => typeof path === 'string' && !!path) }
    }
  } catch {
    // Recent files stay available without the index.
  } finally {
    if (request === quickOpenRequest) quickOpenLoading.value = false
  }
}

// Like VS Code, dismissing the palette returns focus to the editor.
const closeQuickOpen = () => {
  quickOpenVisible.value = false
  if (fileViewVisible.value && selectedWorkspaceFile.value?.editable) void nextTick(() => workspaceEditorRef.value?.focus())
}

// ── File panel: filter, reveal, collapse ──
const fileFilterQuery = ref('')
// The cached index shows at once; a quiet refresh picks up new files.
const activateFileFilter = () => { void refreshFileIndex() }
watch(quickOpenScope, () => { fileFilterQuery.value = '' })
const selectFileFilterItem = async (item: QuickOpenItem) => {
  fileFilterQuery.value = ''
  await selectQuickOpenItem(item)
  await nextTick()
  fileTreeRef.value?.revealSelected()
}
const revealWorkspaceFileInTree = () => {
  fileFilterQuery.value = ''
  fileTreeRef.value?.revealSelected()
}
const collapseWorkspaceTree = () => {
  fileTreeRef.value?.collapseAll()
}

const selectQuickOpenItem = async (item: QuickOpenItem) => {
  quickOpenVisible.value = false
  const target = parseFileTabKey(item.key)
  if (!target) return
  const file: WorkspaceRecentFile = workspaceSwitcherItems.value.find(candidate => fileTabKey(candidate) === item.key)
    ?? { name: item.name, path: target.path, type: 'file', projectId: target.projectId, projectName: null }
  await switchWorkspaceTab(file)
  await nextTick()
  if (selectedWorkspacePath.value === target.path) workspaceEditorRef.value?.focus()
}

// VS Code-style workbench shortcuts. Editor-level shortcuts (e.g. LaTeX
// Ctrl+B for \textbf) run first and mark the event as handled.
const handleWorkbenchShortcut = (event: KeyboardEvent) => {
  if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.shiftKey) return false
  const key = event.key.toLowerCase()
  if (key === 'p' && !event.altKey) {
    // Also replaces the browser's print dialog, as in VS Code for the web.
    event.preventDefault()
    void openQuickOpen()
    return true
  }
  if (key === 'k' && !event.altKey) {
    // Ctrl+K: paper search (the palette, or the top bar when it is shown).
    event.preventDefault()
    if (headerMerged.value) void openQuickOpen('papers')
    else topSearchRef.value?.focus()
    return true
  }
  if (key === 'b' && !isMobile.value) {
    // Ctrl+B: side bar; Ctrl+Alt+B: AI chat (VS Code's secondary side bar).
    event.preventDefault()
    if (event.altKey) void toggleChatPanel()
    else void toggleSidebarPanel()
    return true
  }
  if (key === 'enter' && !event.altKey && workspaceIsLatex.value && !hasPaper.value && sidebarMode.value === 'files') {
    // The editor handles its own Ctrl+Enter; this covers the PDF preview and
    // an unfocused page, never text fields such as the chat input.
    const target = event.target as HTMLElement | null
    if (target !== document.body && !target?.closest('.latex-build-panel')) return false
    event.preventDefault()
    void recompileLatexFromShortcut()
    return true
  }
  if (key === 'g' && !event.altKey) {
    if (hasPaper.value || sidebarMode.value !== 'files' || !selectedWorkspaceFile.value?.editable
      || !markdownEditorVisible.value || htmlPreviewVisible.value) return false
    // Inside CodeMirror the editor keymap already owns Mod-g.
    if ((event.target as HTMLElement | null)?.closest('.cm-editor')) return false
    event.preventDefault()
    workspaceEditorRef.value?.openGotoLine()
    return true
  }
  return false
}

const onDocumentKeydown = (event: KeyboardEvent) => {
  if (handleWorkbenchShortcut(event)) return
  if (isFindShortcut(event) || isReplaceShortcut(event)) {
    if (hasPaper.value || sidebarMode.value !== 'files' || !selectedWorkspaceFile.value?.editable || htmlPreviewVisible.value) return
    // Inside CodeMirror the editor keymap already owns Mod-f / Mod-h.
    if ((event.target as HTMLElement | null)?.closest('.cm-editor')) return

    const wantsReplace = isReplaceShortcut(event)
    event.preventDefault()
    if (markdownPreviewVisible.value) {
      // The rendered preview cannot replace; Ctrl+H switches back to the editor.
      if (wantsReplace && markdownViewMode.value === 'preview') {
        setMarkdownViewMode('edit')
        void nextTick(() => workspaceEditorRef.value?.openReplace())
      } else if (wantsReplace) {
        workspaceEditorRef.value?.openReplace()
      } else {
        openMarkdownSearch()
      }
    } else if (wantsReplace && workspaceCanEdit.value) {
      workspaceEditorRef.value?.openReplace()
    } else {
      workspaceEditorRef.value?.openSearch()
    }
    return
  }

  if (!isSaveShortcut(event)) return
  if (hasPaper.value || sidebarMode.value !== 'files' || !selectedWorkspaceFile.value || !workspaceCanEdit.value) return

  event.preventDefault()
  event.stopPropagation()
  void saveWorkspaceFile()
}

onMounted(async () => {
  window.addEventListener('resize', onResize)
  window.matchMedia?.(WCO_QUERY).addEventListener?.('change', onWindowControlsOverlayChange)
  window.addEventListener('yarc-open-chat', openChatPanel)
  window.addEventListener('yarc-open-temporary-pdf', onOpenTemporaryPdf)
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onDocumentKeydown)
  document.addEventListener('scroll', closeAllContextMenus, true)
  applySidebarPanelWidth()
  const savedChat = Number.parseInt(localStorage.getItem('yarc-chat-width') || '', 10)
  if (Number.isFinite(savedChat)) chatWidth.value = clampPanelWidth(savedChat, CHAT_MIN_WIDTH)

  // Models and IEEE configuration must not hold up restoring a library view.
  void chatStore.fetchModels()
  const ieeeReady = loadIeeeJournalPreferences()
  await Promise.all([
    paperStore.fetchPapers({ limit: 500 }).catch(() => {}),
    api.getCategories().then((res) => { categories.value = res.categories }).catch(() => {}),
    fetchSearchCategories(),
    ...(initialLibraryView?.kind === 'ieee_journal' ? [ieeeReady] : []),
  ])

  if (route.name === 'home' && readPersistedLibraryView()?.kind === initialLibraryView?.kind
    && readPersistedLibraryView()?.id === initialLibraryView?.id) await restorePersistedLibraryView()
})

onBeforeUnmount(() => {
  if (markdownScrollRestoreTimer !== null) window.clearTimeout(markdownScrollRestoreTimer)
  if (markdownPreviewContentTimer !== null) window.clearTimeout(markdownPreviewContentTimer)
  markdownScrollRestoreTimer = null
  markdownPreviewContentTimer = null
  if (workspaceStatsTimer !== null) window.clearTimeout(workspaceStatsTimer)
  if (markdownPreviewScrollFrame !== null) window.cancelAnimationFrame(markdownPreviewScrollFrame)
  markdownPreviewResizeObserver?.disconnect()
  markdownPreviewRef.value?.removeEventListener('load', invalidateMarkdownAnchors, true)
  void liveFiles.releaseAll()
  persistLatexSessions()
  for (const paperId of temporaryPdfPollTimers.keys()) clearTemporaryPdfPoll(paperId)
  window.removeEventListener('resize', onResize)
  window.matchMedia?.(WCO_QUERY).removeEventListener?.('change', onWindowControlsOverlayChange)
  window.removeEventListener('yarc-open-chat', openChatPanel)
  window.removeEventListener('yarc-open-temporary-pdf', onOpenTemporaryPdf)
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onDocumentKeydown)
  document.removeEventListener('scroll', closeAllContextMenus, true)
  if (workspaceFilesRefreshTimer !== null) {
    window.clearTimeout(workspaceFilesRefreshTimer)
    workspaceFilesRefreshTimer = null
  }
  workspaceFilesRefreshPaths.clear()
  workspaceFilesRefreshAll = false
})

// ── Drag resize ──────────────────────────────────────────────────────────────

let resizing: 'left' | 'right' | null = null
let startX = 0
let startW = 0
let dragRaf = 0
let pendingDragX: number | null = null

const startResize = (side: 'left' | 'right', e: MouseEvent) => {
  resizing = side
  startX = e.clientX
  startW = side === 'left' ? sidebarWidth.value : chatWidth.value
  document.addEventListener('mousemove', onDrag)
  document.addEventListener('mouseup', stopResize)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.body.classList.add('resizing-panels')
  // Force-disable transitions on the actual elements.
  const sidebar = document.querySelector('.app-sidebar') as HTMLElement
  const chat = document.querySelector('.app-chat') as HTMLElement
  if (sidebar) sidebar.style.transition = 'none'
  if (chat) chat.style.transition = 'none'
}

const applyDrag = () => {
  dragRaf = 0
  if (!resizing || pendingDragX === null) return
  const x = pendingDragX
  pendingDragX = null
  const d = x - startX
  if (resizing === 'left') {
    sidebarWidth.value = clampPanelWidth(startW + d, SIDEBAR_MIN_WIDTH)
  } else {
    // The left dock grows to the right; docked / floating grow to the left.
    chatWidth.value = clampPanelWidth(chatForm.value === 'left' ? startW + d : startW - d, CHAT_MIN_WIDTH)
  }
}

const onDrag = (e: MouseEvent) => {
  if (!resizing) return
  pendingDragX = e.clientX
  if (!dragRaf) dragRaf = requestAnimationFrame(applyDrag)
}

const stopResize = () => {
  const wasResizing = resizing
  resizing = null
  pendingDragX = null
  if (dragRaf) {
    cancelAnimationFrame(dragRaf)
    dragRaf = 0
  }
  document.removeEventListener('mousemove', onDrag)
  document.removeEventListener('mouseup', stopResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  document.body.classList.remove('resizing-panels')
  // Restore transitions.
  const sidebar = document.querySelector('.app-sidebar') as HTMLElement
  const chat = document.querySelector('.app-chat') as HTMLElement
  if (sidebar) sidebar.style.transition = ''
  if (chat) chat.style.transition = ''
  if (wasResizing === 'left') {
    localStorage.setItem('yarc-sidebar-width', String(sidebarWidth.value))
    rememberSidebarPanelWidth()
  } else if (wasResizing === 'right') {
    localStorage.setItem('yarc-chat-width', String(chatWidth.value))
  }
}

// ── Paper / note selection ──────────────────────────────────────────────────

watch(() => [route.name, route.params.id], async ([name, id]) => {
  readerLoadError.value = null
  if (name === 'paper-detail' && id && typeof id === 'string') {
    const existing = readerTabs.value.find((tab) => tab.paper.id === id)
    // Temporary IDs are browser-session identities, not library paper IDs.
    // A refreshed/old link must show an actionable notice, not query /papers/:id.
    if (!existing && id.startsWith('preview-')) {
      paperStore.currentPaper = null
      noteStore.notes = []
      readerLoadError.value = { paperId: id, message: missingTemporaryReaderMessage }
      return
    }
    if (existing?.temporaryPdfUrl) {
      paperStore.currentPaper = null
      noteStore.notes = []
      notesDraft.value = ''
      editingNoteId.value = null
      if (isMobile.value) mobileSidebar.value = false
      return
    }
    // Re-selecting an open tab should show its existing reader immediately.
    if (existing) {
      existing.lastAccessedAt = Date.now()
      paperStore.currentPaper = existing.paper
    }
    try {
      if (!existing) await paperStore.fetchPaper(id)
      if (activePaperId.value !== id) return
      if (paperStore.currentPaper?.id === id) touchReaderTab(paperStore.currentPaper)
      await noteStore.fetchNotes(id)
    } catch (err) {
      if (activePaperId.value === id && !existing) {
        readerLoadError.value = { paperId: id, message: (err as Error).message || '无法打开论文，请返回文献库重试。' }
      }
    }
    if (isMobile.value) mobileSidebar.value = false
  } else {
    paperStore.currentPaper = null
    noteStore.notes = []
    notesDraft.value = ''
    editingNoteId.value = null
  }
}, { immediate: true })

const openPaper = async (id: string) => {
  if (!hasPaper.value && sidebarMode.value === 'files' && selectedWorkspaceFile.value && !(await prepareWorkspaceSwitch())) return
  void router.push(`/paper/${id}`)
}
const backToLibrary = () => router.push('/')
const setPdfViewer = (paperId: string, viewer: any) => {
  if (viewer) pdfViewer.value[paperId] = viewer
  else delete pdfViewer.value[paperId]
}
const getActivePdfViewer = () => pdfViewer.value[activePaperId.value]
const onNoteClick = (note: Note) => { getActivePdfViewer()?.scrollToNote(note) }

const openUpload = () => {
  showUpload.value = true
  mobileSidebar.value = false
}

// Get current category ID for upload
const uploadCategoryId = computed(() => {
  if (!selectedCategory.value || selectedCategory.value === '__uncategorized') return null
  return selectedCategory.value
})

const openChatPanel = (e?: Event) => {
  if (isMobile.value) {
    mobileChat.value = true
    mobileSidebar.value = false
  } else {
    chatOpen.value = true
  }
  const prompt = (e as CustomEvent)?.detail?.prompt
  if (prompt) chatStore.pendingPrompt = prompt
}

const refreshLibrary = async () => {
  await Promise.all([
    paperStore.fetchPapers({ limit: 500 }),
    api.getCategories().then((res) => { categories.value = res.categories }).catch(() => {}),
  ])
}

let libraryRefreshTimer: number | null = null
let searchCategoryRefreshTimer: number | null = null

const refreshLibrarySoon = () => {
  if (libraryRefreshTimer !== null) window.clearTimeout(libraryRefreshTimer)
  libraryRefreshTimer = window.setTimeout(() => {
    libraryRefreshTimer = null
    refreshLibrary().catch(() => {})
  }, 200)
}

const refreshSearchCategoriesSoon = () => {
  if (searchCategoryRefreshTimer !== null) window.clearTimeout(searchCategoryRefreshTimer)
  searchCategoryRefreshTimer = window.setTimeout(() => {
    searchCategoryRefreshTimer = null
    fetchSearchCategories().catch(() => {})
  }, 200)
}

// Refetch one directory listing; if it vanished, fall back to its nearest
// loaded ancestor (finally the root) instead of reloading the whole tree.
const refreshWorkspaceListing = async (path: string): Promise<void> => {
  try {
    await refreshWorkspaceDirectory(path)
  } catch {
    if (path) await refreshWorkspaceListing(workspaceRefreshTarget(workspaceFiles.value, path))
    else await loadWorkspaceFiles(true)
  }
}

const refreshWorkspaceFilesSoon = (changedPath?: string) => {
  workspaceFilesStale = true
  if (sidebarMode.value !== 'files') return

  // Collect every directory touched during the debounce window. An agent
  // writing several files at once must refresh all of their folders, not only
  // the last one reported.
  if (changedPath) {
    workspaceFilesRefreshPaths.add(workspaceRefreshTarget(workspaceFiles.value, normalizeWorkspaceFilePath(changedPath)))
  } else {
    workspaceFilesRefreshAll = true
  }

  if (workspaceFilesRefreshTimer !== null) window.clearTimeout(workspaceFilesRefreshTimer)
  workspaceFilesRefreshTimer = window.setTimeout(() => {
    workspaceFilesRefreshTimer = null
    const paths = Array.from(workspaceFilesRefreshPaths)
    const all = workspaceFilesRefreshAll
    workspaceFilesRefreshPaths.clear()
    workspaceFilesRefreshAll = false
    if (all) void loadWorkspaceFiles(true)
    else for (const path of paths) void refreshWorkspaceListing(path)
  }, 80)
}

const onRealtimeLibraryChanged = () => refreshLibrarySoon()
const onRealtimeCategoriesChanged = () => refreshLibrarySoon()
const onRealtimeSearchCategoriesChanged = () => refreshSearchCategoriesSoon()
const onPiConfigChanged = () => {
  chatStore.fetchModels().catch(() => {})
  if (chatStore.currentConvId && chatStore.currentBranchId) {
    chatStore.loadRuntimeSnapshot(chatStore.currentConvId, chatStore.currentBranchId).catch(() => {})
  }
}
const onRealtimeNotesChanged = (event: Event) => {
  const paperId = (event as CustomEvent)?.detail?.paperId
  const currentId = typeof route.params.id === 'string' ? route.params.id : ''
  if (paperId && currentId === paperId) noteStore.fetchNotes(paperId).catch(() => {})
}

const normalizeWorkspaceFilePath = (path?: string | null) => (path || '').replace(/\\/g, '/').replace(/^\/+/, '')

const refreshOpenWorkspaceFileContent = async (changedPath?: string) => {
  const normalizedChangedPath = normalizeWorkspaceFilePath(changedPath)
  const candidatePaths = new Set<string>()

  if (isWorkspaceFile(selectedWorkspaceFile.value) && selectedWorkspaceFile.value.editable) {
    candidatePaths.add(selectedWorkspaceFile.value.path)
  }
  for (const tab of openWorkspaceTabs.value) {
    if (isWorkspaceFile(tab.file) && tab.file.editable && !tab.file.readonly) candidatePaths.add(tab.file.path)
  }

  for (const path of candidatePaths) {
    // On exact save/create events we only need to refresh the affected file.
    // External changes for an open live file arrive through its WebSocket; the
    // HTTP fallback below is reserved for non-live tabs.
    if (normalizedChangedPath && path !== normalizedChangedPath) continue

    try {
      const live = liveFiles.get(path)
      if (live) {
        // The WebSocket live document is authoritative for an open editable
        // file. Do not fall back to a cacheable HTTP response here: a stale
        // Service Worker response must never overwrite a live document.
        continue
      }
      const res = await api.getFileContent(path)
      const isCurrent = selectedWorkspacePath.value === path
      const tab = openWorkspaceTabs.value.find((item) => item.file.path === path)
      const previousSavedContent = isCurrent ? workspaceSavedContent.value : tab?.savedContent
      const isDirty = isCurrent ? workspaceDirty.value : !!tab && tab.content !== tab.savedContent
      const diskContentChanged = previousSavedContent !== undefined && previousSavedContent !== res.content

      if (isCurrent) {
        workspaceLanguage.value = res.language
        workspaceModified.value = res.modified
        workspaceSavedContent.value = res.content
        if (!isDirty) workspaceContent.value = res.content
      }

      if (tab) {
        tab.language = res.language
        tab.modified = res.modified
        tab.savedContent = res.content
        if (!isDirty) tab.content = res.content
      }

      if (isCurrent) {
        if (isDirty && diskContentChanged && workspaceContent.value !== res.content) {
          filesError.value = '文件已在磁盘更新；当前有未保存修改，未自动覆盖。'
        }
        snapshotCurrentWorkspaceTab()
      }
    } catch (err) {
      if (selectedWorkspacePath.value === path) {
        filesError.value = (err as Error).message || '刷新文件内容失败'
      }
    }
  }
}

const handleRealtimeWorkspaceFilesChanged = (event: Event) => {
  const detail = (event as CustomEvent)?.detail || {}
  const action = typeof detail.action === 'string' ? detail.action : ''
  const changedPath = typeof detail.path === 'string' ? detail.path : ''

  if (action === 'delete' && changedPath) {
    removeWorkspacePathLocally(changedPath)
    return
  }

  if (action !== 'live-save') refreshWorkspaceFilesSoon(changedPath || undefined)

  if (action === 'external-change') {
    void refreshOpenWorkspaceFileContent(changedPath || undefined)
  } else if (changedPath && ['save', 'create-file'].includes(action)) {
    void refreshOpenWorkspaceFileContent(changedPath)
  }
}

const onRealtimeFilesChanged = (event: Event) => {
  if (isProjectWorkspace.value) return
  handleRealtimeWorkspaceFilesChanged(event)
}

const onRealtimeProjectFilesChanged = (event: Event) => {
  const detail = (event as CustomEvent)?.detail || {}
  if (!isProjectWorkspace.value || detail.projectId !== projectWorkspaceId.value) return
  handleRealtimeWorkspaceFilesChanged(event)
}

onMounted(() => {
  window.addEventListener('yarc-library-changed', onRealtimeLibraryChanged)
  window.addEventListener('yarc-categories-changed', onRealtimeCategoriesChanged)
  window.addEventListener('yarc-search-categories-changed', onRealtimeSearchCategoriesChanged)
  window.addEventListener('yarc-pi-config-changed', onPiConfigChanged)
  window.addEventListener('yarc-notes-changed', onRealtimeNotesChanged)
  window.addEventListener('yarc-files-changed', onRealtimeFilesChanged)
  window.addEventListener('yarc-project-files-changed', onRealtimeProjectFilesChanged)
})

onBeforeUnmount(() => {
  window.removeEventListener('yarc-library-changed', onRealtimeLibraryChanged)
  window.removeEventListener('yarc-categories-changed', onRealtimeCategoriesChanged)
  window.removeEventListener('yarc-search-categories-changed', onRealtimeSearchCategoriesChanged)
  window.removeEventListener('yarc-pi-config-changed', onPiConfigChanged)
  window.removeEventListener('yarc-notes-changed', onRealtimeNotesChanged)
  window.removeEventListener('yarc-files-changed', onRealtimeFilesChanged)
  window.removeEventListener('yarc-project-files-changed', onRealtimeProjectFilesChanged)
  if (libraryRefreshTimer !== null) window.clearTimeout(libraryRefreshTimer)
  if (searchCategoryRefreshTimer !== null) window.clearTimeout(searchCategoryRefreshTimer)
  if (workspaceFilesRefreshTimer !== null) {
    window.clearTimeout(workspaceFilesRefreshTimer)
    workspaceFilesRefreshTimer = null
  }
  workspaceFilesRefreshPaths.clear()
  workspaceFilesRefreshAll = false
})

const openContextMenu = (e: Event, cat?: { id: string; name: string; parentId?: string | null }) => {
  e.preventDefault()
  e.stopPropagation()
  const me = e as MouseEvent
  if (cat) {
    const isChild = !!cat.parentId
    contextMenu.value = { visible: true, x: me.clientX, y: me.clientY, categoryId: cat.id, categoryName: cat.name, isBlank: false, isChild }
  } else {
    contextMenu.value = { visible: true, x: me.clientX, y: me.clientY, categoryId: '', categoryName: '', isBlank: true, isChild: false }
  }
}

const closeContextMenu = () => { contextMenu.value.visible = false }
const closeAllContextMenus = () => {
  if (contextMenu.value.visible) closeContextMenu()
  if (paperContextMenu.value.visible) closePaperContextMenu()
  if (searchCategoryContextMenu.value.visible) closeSearchCategoryContextMenu()
  if (searchPaperContextMenu.value.visible) closeSearchPaperContextMenu()
  if (fileContextMenu.value.visible) closeFileContextMenu()
  if (ieeeJournalContextMenu.value.visible) ieeeJournalContextMenu.value.visible = false
}

const contextAddChild = () => {
  addingToParentId.value = contextMenu.value.isBlank ? null : contextMenu.value.categoryId
  addingCategoryName.value = ''
  closeContextMenu()
}

const confirmAddCategory = async () => {
  const name = addingCategoryName.value.trim()
  if (!name) { addingToParentId.value = '__hidden'; return }
  try {
    await api.createCategory({ name, parentId: addingToParentId.value || undefined })
    await refreshLibrary()
  } catch (err) { alert((err as Error).message) }
  addingToParentId.value = '__hidden'
  addingCategoryName.value = ''
}

const contextRename = () => {
  renamingCategoryId.value = contextMenu.value.categoryId
  renamingValue.value = contextMenu.value.categoryName
  closeContextMenu()
}

const confirmRename = async () => {
  const name = renamingValue.value.trim()
  const id = renamingCategoryId.value
  renamingCategoryId.value = null
  if (!name || !id) return
  const original = categories.value.find(c => c.id === id)?.name
  if (name === original) return
  try {
    await api.updateCategory(id, { name })
    await refreshLibrary()
  } catch (err) { alert((err as Error).message) }
}

const contextDelete = async () => {
  const id = contextMenu.value.categoryId
  const name = contextMenu.value.categoryName
  closeContextMenu()
  if (!await showConfirm(`删除分类「${name}」？文献将变为未分类。`, true)) return
  api.deleteCategory(id).then(() => {
    if (selectedCategory.value === id) selectedCategory.value = null
    refreshLibrary()
  }).catch((err) => alert(err.message))
}

const onDocumentClick = () => {
  if (contextMenu.value.visible) closeContextMenu()
  if (paperContextMenu.value.visible) closePaperContextMenu()
  if (searchCategoryContextMenu.value.visible) closeSearchCategoryContextMenu()
  if (searchPaperContextMenu.value.visible) closeSearchPaperContextMenu()
  if (fileContextMenu.value.visible) closeFileContextMenu()
  if (ieeeJournalContextMenu.value.visible) ieeeJournalContextMenu.value.visible = false
  if (chatFormMenuOpen.value) chatFormMenuOpen.value = false
  if (latexLayoutMenuOpen.value) latexLayoutMenuOpen.value = false
}

const openPaperContextMenu = (e: MouseEvent, paper: any) => {
  if (isSearchCategoryView.value) {
    openSearchPaperContextMenu(e, paper)
    return
  }

  e.preventDefault()
  e.stopPropagation()
  // Estimate max height: 4 items + sub-menu with categories (~6 items)
  const menuH = Math.min(400, window.innerHeight * 0.8)
  const menuW = 220, pad = 8
  let x = e.clientX, y = e.clientY
  if (x + menuW > window.innerWidth - pad) x = window.innerWidth - menuW - pad
  if (y + menuH > window.innerHeight - pad) y = Math.max(pad, window.innerHeight - menuH - pad)
  if (y < pad) y = pad
  paperContextMenu.value = { visible: true, x, y, paperId: paper.id, paperTitle: paper.title }
  paperCategoryPicker.value = false
}
const closePaperContextMenu = () => {
  paperContextMenu.value.visible = false
  paperCategoryPicker.value = false
  subFlyoutCategoryId.value = null
  flyoutHovered.value = false
  if (closePickerTimer) { clearTimeout(closePickerTimer); closePickerTimer = null }
}

const onCategoryPickerHover = (e: MouseEvent) => {
  if (closePickerTimer) { clearTimeout(closePickerTimer); closePickerTimer = null }
  paperCategoryPicker.value = true
  const target = e.currentTarget as HTMLElement
  const rect = target.getBoundingClientRect()
  const flyoutW = 200, flyoutH = Math.min(320, window.innerHeight * 0.7), pad = 8
  let x = rect.right + 4
  let y = rect.top
  if (x + flyoutW > window.innerWidth - pad) x = rect.left - flyoutW - 4
  if (y + flyoutH > window.innerHeight - pad) y = window.innerHeight - flyoutH - pad
  if (y < pad) y = pad
  flyoutPos.value = { x, y }
}

const scheduleClosePicker = () => {
  closePickerTimer = setTimeout(() => {
    if (!flyoutHovered.value) { paperCategoryPicker.value = false; subFlyoutCategoryId.value = null }
  }, 150)
}

const onFlyoutEnter = () => {
  flyoutHovered.value = true
  if (closePickerTimer) { clearTimeout(closePickerTimer); closePickerTimer = null }
}
const onFlyoutLeave = () => {
  flyoutHovered.value = false
  scheduleClosePicker()
}

const onSubCategoryHover = (e: MouseEvent, catId: string) => {
  subFlyoutCategoryId.value = catId
  const target = e.currentTarget as HTMLElement
  const rect = target.getBoundingClientRect()
  const flyoutW = 180, flyoutH = Math.min(260, window.innerHeight * 0.6), pad = 8
  let x = rect.right + 4
  let y = rect.top
  if (x + flyoutW > window.innerWidth - pad) x = rect.left - flyoutW - 4
  if (y + flyoutH > window.innerHeight - pad) y = window.innerHeight - flyoutH - pad
  if (y < pad) y = pad
  subFlyoutPos.value = { x, y }
}

const paperCmiViewDetails = async () => {
  const paperId = paperContextMenu.value.paperId
  const p = paperStore.papers.find(p => p.id === paperContextMenu.value.paperId)
  paperDetails.value = p || null
  closePaperContextMenu()
  showPaperDetailsModal.value = true
  if (!paperId) return
  try {
    const res = await api.getPaper(paperId)
    paperDetails.value = res.paper
  } catch {
    // Keep the list item details visible if the detail request fails.
  }
}

const showPaperDetails = () => {
  paperDetails.value = activePaper.value
  showPaperDetailsModal.value = true
}

const paperCmiAiSummary = async (paper?: any) => {
  const target = paper || paperStore.papers.find(p => p.id === paperContextMenu.value.paperId)
  if (!target) { closePaperContextMenu(); return }
  closePaperContextMenu()
  try {
    await api.summarizePaper(target.id)
    await refreshLibrary()
  } catch (err) {
    alert((err as Error).message)
  }
}

const reparseActionOptions: Array<{ value: ReparseAction; label: string; description: string }> = [
  { value: 'mineru', label: '重新 MinerU 解析', description: '重新解析 PDF，并替换已有 MinerU 结果。' },
  { value: 'embedding', label: '重新向量化', description: '根据现有或本次 MinerU 结果重建向量索引。' },
  { value: 'metadata', label: '刷新元数据', description: '根据 MinerU 提取的标识重新查询标题、作者、年份、期刊等。' },
  { value: 'abstract', label: '重新提取摘要', description: '从 MinerU 解析结果中重新提取并替换摘要。' },
]

const reparseActionValues: ReparseAction[] = reparseActionOptions.map(option => option.value)
const selectedReparseActionList = computed(() => reparseActionValues.filter(action => selectedReparseActions.value.has(action)))
const reparseCanUseMineruOutput = computed(() => !!reparseInfo.value?.mineruAvailable || selectedReparseActions.value.has('mineru'))
const isReparseActionDisabled = (action: ReparseAction) => action !== 'mineru' && !reparseCanUseMineruOutput.value

const toggleReparseAction = (action: ReparseAction, checked?: boolean) => {
  if (isReparseActionDisabled(action)) return
  const next = new Set(selectedReparseActions.value)
  const shouldSelect = checked ?? !next.has(action)
  if (shouldSelect) next.add(action)
  else next.delete(action)
  // Without an existing MinerU result, dependent actions cannot outlive the
  // MinerU selection that makes them valid.
  if (action === 'mineru' && !reparseInfo.value?.mineruAvailable && !shouldSelect) {
    next.delete('embedding')
    next.delete('metadata')
    next.delete('abstract')
  }
  selectedReparseActions.value = next
}

const selectAllReparseActions = () => {
  selectedReparseActions.value = new Set(reparseActionValues)
}

const invertReparseActions = () => {
  const next = new Set(reparseActionValues.filter(action => !selectedReparseActions.value.has(action)))
  if (!reparseInfo.value?.mineruAvailable && !next.has('mineru') && Array.from(next).some(action => action !== 'mineru')) {
    next.add('mineru')
  }
  selectedReparseActions.value = next
}

const clearReparseActions = () => {
  selectedReparseActions.value = new Set()
}

const openReparseDialog = async () => {
  const id = paperContextMenu.value.paperId
  closePaperContextMenu()
  if (!id) return
  showReparseDialog.value = true
  reparseInfoLoading.value = true
  reparseError.value = ''
  reparseInfo.value = null
  selectedReparseActions.value = new Set(reparseActionValues)
  try {
    const response = await api.getReparseInfo(id)
    reparseInfo.value = response.info
  } catch (err) {
    reparseError.value = (err as Error).message || '无法加载论文状态'
  } finally {
    reparseInfoLoading.value = false
  }
}

const submitReparseActions = async () => {
  const info = reparseInfo.value
  const actions = selectedReparseActionList.value
  if (!info || !actions.length || reparseSubmitting.value) return
  reparseSubmitting.value = true
  reparseError.value = ''
  try {
    await api.reparsePaper(info.id, actions)
    showReparseDialog.value = false
    await refreshLibrary()
    if (route.params.id === info.id) await paperStore.fetchPaper(info.id)
  } catch (err) {
    reparseError.value = (err as Error).message || '无法创建重新解析任务'
  } finally {
    reparseSubmitting.value = false
  }
}

const paperCmiReparse = () => {
  void openReparseDialog()
}

const paperCmiDelete = async () => {
  const id = paperContextMenu.value.paperId
  closePaperContextMenu()
  if (!await showConfirm('确认删除此文献？', true)) return
  await paperStore.deletePaper(id)
  readerTabs.value = readerTabs.value.filter((tab) => tab.paper.id !== id)
  if (route.params.id === id) await backToLibrary()
  await refreshLibrary()
}

const assignPaperCategory = async (categoryId: string | null) => {
  const id = paperContextMenu.value.paperId
  closePaperContextMenu()
  await useApi().updatePaper(id, { categoryId })
  await refreshLibrary()
}

const onCategoryListBlankClick = (e: MouseEvent) => {
  // If click landed on an input inside adding/rename row, let it handle naturally
  const target = e.target as HTMLElement
  if (target.tagName === 'INPUT') return
  // If adding or renaming, confirm (which cancels if empty/unchanged)
  if (addingToParentId.value !== '__hidden') confirmAddCategory()
  if (renamingCategoryId.value) confirmRename()
  if (addingSearchCategory.value) confirmAddSearchCategory()
}

const handleDeletePaper = async (e: Event, id: string) => {
  e.stopPropagation()
  if (isSearchCategoryView.value) {
    await handleDeleteSearchPaper(e, id)
    return
  }
  if (!await showConfirm('确认删除此文献？', true)) return
  await paperStore.deletePaper(id)
  readerTabs.value = readerTabs.value.filter((tab) => tab.paper.id !== id)
  if (route.params.id === id) await backToLibrary()
  await refreshLibrary()
}

const handlePaperRowActivate = (paper: any) => {
  if (isSearchCategoryView.value) {
    showSearchPaperPopup(paper)
    return
  }
  void openPaper(paper.id)
}

const openPaperSource = (e: Event, url?: string) => {
  e.stopPropagation()
  if (!url) return
  window.open(url, '_blank', 'noopener')
}

const handleDeleteSearchPaper = async (e: Event, id: string) => {
  e.stopPropagation()
  const categoryId = selectedSearchCategory.value
  if (!categoryId) return
  if (!await showConfirm('确认从搜索收藏中删除此论文？', true)) return
  try {
    await api.removePaperFromSearchCategory(categoryId, id)
    searchCategoryPapers.value = searchCategoryPapers.value.filter((paper) => paper.id !== id)
    selectedPaperIds.value.delete(id)
    await fetchSearchCategories()
  } catch (err) {
    alert((err as Error).message)
  }
}

// Batch operations
const handleBatchDelete = async () => {
  const count = selectedPaperIds.value.size
  if (count === 0) return

  if (isSearchCategoryView.value) {
    const categoryId = selectedSearchCategory.value
    if (!categoryId) return
    if (!await showConfirm(`确认从搜索收藏中删除选中的 ${count} 篇论文？`, true)) return
    const ids = Array.from(selectedPaperIds.value)
    try {
      await Promise.all(ids.map((id) => api.removePaperFromSearchCategory(categoryId, id)))
      searchCategoryPapers.value = searchCategoryPapers.value.filter((paper) => !ids.includes(paper.id))
      clearSelection()
      await fetchSearchCategories()
    } catch (err) {
      console.error('Batch delete search papers failed:', err)
      alert((err as Error).message)
    }
    return
  }

  if (!await showConfirm(`确认删除选中的 ${count} 篇文献？`, true)) return

  const ids = Array.from(selectedPaperIds.value)
  try {
    await api.batchDeletePapers(ids)
    // Remove deleted papers from reader tabs
    readerTabs.value = readerTabs.value.filter((tab) => !ids.includes(tab.paper.id))
    // If current paper is deleted, go back to library
    if (route.params.id && ids.includes(route.params.id as string)) {
      await backToLibrary()
    }
    clearSelection()
    await refreshLibrary()
  } catch (err) {
    console.error('Batch delete failed:', err)
  }
}

const handleBatchMove = async () => {
  const count = selectedPaperIds.value.size
  if (count === 0) return

  // Open move dialog
  moveTargetCategory.value = ''
  showMoveDialog.value = true
}

const handleBatchSummarize = async () => {
  const count = selectedPaperIds.value.size
  if (count === 0 || isSearchCategoryView.value) return
  if (!await showConfirm(`为选中的 ${count} 篇文献生成总结笔记？任务会进入后台队列，并按队列限制调用 LLM。`)) return

  const ids = Array.from(selectedPaperIds.value)
  try {
    const result = await api.batchSummarizePapers(ids)
    clearSelection()
    await refreshLibrary()
    if (result.errors?.length) {
      alert(`已入队 ${result.enqueued} 篇，失败 ${result.errors.length} 篇。`)
    }
  } catch (err) {
    console.error('Batch summarize failed:', err)
    alert((err as Error).message)
  }
}

const confirmBatchMove = async () => {
  const categoryId = moveTargetCategory.value === 'uncategorized' ? null : (moveTargetCategory.value || null)
  const ids = Array.from(selectedPaperIds.value)

  // Check if any paper is already in this category
  const papersToMove = paperStore.papers.filter(p => ids.includes(p.id))
  const allSameCategory = papersToMove.every(p => p.categoryId === categoryId)

  if (allSameCategory && papersToMove.length > 0) {
    // All papers already in target category, do nothing
    showMoveDialog.value = false
    clearSelection()
    return
  }

  try {
    await api.batchMovePapers(ids, categoryId)
    showMoveDialog.value = false
    clearSelection()
    await refreshLibrary()
  } catch (err) {
    console.error('Batch move failed:', err)
  }
}

const createSideNote = async () => {
  const paperId = activePaper.value?.id
  const content = notesDraft.value.trim()
  if (!paperId || !content) return
  await noteStore.createNote({ paperId, content, kind: 'note' })
  notesDraft.value = ''
}

const startEditNote = (e: Event, note: Note) => {
  e.stopPropagation()
  editingNoteId.value = note.id
  editingNoteContent.value = note.content || ''
}

const saveEditNote = async (e?: Event) => {
  e?.stopPropagation()
  if (!editingNoteId.value) return
  await noteStore.updateNote(editingNoteId.value, { content: editingNoteContent.value })
  editingNoteId.value = null
  editingNoteContent.value = ''
}

const cancelEditNote = (e?: Event) => {
  e?.stopPropagation()
  editingNoteId.value = null
  editingNoteContent.value = ''
}

const deleteNote = async (e: Event, id: string) => {
  e.stopPropagation()
  if (!await showConfirm('确认删除这条笔记？', true)) return
  await noteStore.deleteNote(id)
}

// Search related functions
const jumpToPendingSearchPage = async () => {
  const page = pendingSearchPage.value
  if (!page) return

  await nextTick()
  let attempts = 0
  const tryJump = () => {
    const viewer = getActivePdfViewer()
    if (viewer?.goToPage) {
      viewer.goToPage(page)
      pendingSearchPage.value = null
      return
    }
    if (attempts++ < 20) window.setTimeout(tryJump, 120)
  }
  tryJump()
}

const handleSearchSelect = async (paper: any) => {
  if (paper?.source === 'local' && paper.id) {
    pendingSearchPage.value = Number.isFinite(Number(paper.pageNumber)) ? Number(paper.pageNumber) : null
    if (route.params.id !== paper.id) {
      await router.push(`/paper/${paper.id}`)
    }
    await jumpToPendingSearchPage()
    return
  }

  showSearchPaperPopup(paper)
}

const handleSearchSave = (papers: any[]) => {
  papersToSave.value = papers
  showSaveToCategory.value = true
}

const handleSearchImportPdf = (papers: any[]) => {
  papersToImport.value = papers
  showImportToLibrary.value = true
}

const getTemporaryPdfSource = (paper: any): string | null => {
  const source = paper?.pdfUrl || paper?.openAccessPdf?.url
  return typeof source === 'string' && source.trim() ? source.trim() : null
}

const openTemporaryPdf = async (paper: any) => {
  const source = getTemporaryPdfSource(paper)
  if (!source) return
  if (!hasPaper.value && sidebarMode.value === 'files' && selectedWorkspaceFile.value && !(await prepareWorkspaceSwitch())) return

  const temporaryPdfUrl = useTemporaryPdfUrl(source)
  let tab = readerTabs.value.find((item) => item.temporaryPdfUrl === temporaryPdfUrl)
  if (!tab) {
    const now = new Date().toISOString()
    const id = `preview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const temporaryPaper: Paper = {
      id,
      title: typeof paper?.title === 'string' && paper.title.trim() ? paper.title.trim() : '临时 PDF',
      abstract: typeof paper?.abstract === 'string' ? paper.abstract : null,
      authors: Array.isArray(paper?.authors) ? paper.authors.filter((author: unknown): author is string => typeof author === 'string') : [],
      year: typeof paper?.year === 'number' ? paper.year : null,
      doi: typeof paper?.doi === 'string' ? paper.doi : null,
      arxivId: typeof paper?.arxivId === 'string' ? paper.arxivId : null,
      url: typeof paper?.url === 'string' ? paper.url : null,
      filePath: null,
      fileSize: null,
      categoryId: null,
      parseStatus: 'temporary',
      embeddingStatus: 'temporary',
      embeddingProgress: 0,
      summaryStatus: 'temporary',
      summary: null,
      tags: [],
      journal: typeof paper?.journal === 'string' ? paper.journal : undefined,
      venue: typeof paper?.venue === 'string' ? paper.venue : undefined,
      createdAt: now,
      updatedAt: now,
    }
    touchReaderTab(temporaryPaper)
    tab = readerTabs.value.find((item) => item.paper.id === id)
    if (tab) {
      tab.temporaryPdfUrl = temporaryPdfUrl
      tab.temporaryPdfStatus = 'parsing'
      void startTemporaryPdfParse(tab.paper.id, source, temporaryPaper.title)
    }
  } else if (!tab.temporaryPdfId && tab.temporaryPdfStatus !== 'parsing') {
    tab.temporaryPdfStatus = 'parsing'
    tab.temporaryPdfError = undefined
    void startTemporaryPdfParse(tab.paper.id, source, tab.paper.title)
  }

  if (tab && route.params.id !== tab.paper.id) await router.push(`/paper/${tab.paper.id}`)
}

const onOpenTemporaryPdf = (event: Event) => {
  const paper = (event as CustomEvent<unknown>).detail
  if (!paper || typeof paper !== 'object') return
  void openTemporaryPdf(paper)
}

const handleImportStarted = (job: any) => {
  showImportToLibrary.value = false
  papersToImport.value = []
  console.info('PDF import job started:', job?.id)
}

const handlePapersSaved = async (count: number) => {
  showSaveToCategory.value = false
  papersToSave.value = []
  await refreshLibrary()
  alert(`成功保存 ${count} 篇论文`)
}

// Search categories functions
const fetchSearchCategories = async () => {
  try {
    const res = await fetch('/api/search-categories/flat')
    const data = await res.json()
    searchCategories.value = data.categories || []
  } catch (err) {
    console.error('Failed to fetch search categories:', err)
  }
}

// Search category inline add
const addingSearchCategory = ref(false)
const addingSearchCategoryName = ref('')

const startAddSearchCategory = () => {
  addingSearchCategory.value = true
  addingSearchCategoryName.value = ''
}

const openSearchCategoryContextMenu = (e: MouseEvent, cat: { id: string; name: string }) => {
  e.preventDefault()
  e.stopPropagation()
  searchCategoryContextMenu.value = { visible: true, x: e.clientX, y: e.clientY, categoryId: cat.id, categoryName: cat.name }
}

const closeSearchCategoryContextMenu = () => {
  searchCategoryContextMenu.value.visible = false
}

const deleteSearchCategoryFromMenu = async () => {
  const id = searchCategoryContextMenu.value.categoryId
  const name = searchCategoryContextMenu.value.categoryName
  closeSearchCategoryContextMenu()
  if (!id) return
  if (!await showConfirm(`删除搜索收藏分类「${name}」？其中收藏的论文也会移除。`, true)) return
  try {
    await api.deleteSearchCategory(id)
    if (selectedSearchCategory.value === id) {
      selectedSearchCategory.value = null
      searchCategoryPapers.value = []
      persistLibraryView({ kind: 'category', id: null })
      clearSelection()
    }
    await fetchSearchCategories()
  } catch (err) {
    alert((err as Error).message)
  }
}

const openSearchPaperContextMenu = (e: MouseEvent, paper: any) => {
  e.preventDefault()
  e.stopPropagation()
  const menuH = 132
  const menuW = 180
  const pad = 8
  let x = e.clientX
  let y = e.clientY
  if (x + menuW > window.innerWidth - pad) x = window.innerWidth - menuW - pad
  if (y + menuH > window.innerHeight - pad) y = Math.max(pad, window.innerHeight - menuH - pad)
  searchPaperContextMenu.value = { visible: true, x, y, paperId: paper.id, paperTitle: paper.title }
}

const closeSearchPaperContextMenu = () => {
  searchPaperContextMenu.value.visible = false
}

const searchPaperFromMenu = computed(() =>
  searchCategoryPapers.value.find((paper) => paper.id === searchPaperContextMenu.value.paperId) || null
)

const viewSearchPaperFromMenu = () => {
  const paper = searchPaperFromMenu.value
  closeSearchPaperContextMenu()
  if (paper) showSearchPaperPopup(paper)
}

const openSearchPaperSourceFromMenu = () => {
  const url = searchPaperFromMenu.value?.url
  closeSearchPaperContextMenu()
  if (url) window.open(url, '_blank', 'noopener')
}

const deleteSearchPaperFromMenu = async () => {
  const id = searchPaperContextMenu.value.paperId
  closeSearchPaperContextMenu()
  if (!id) return
  await handleDeleteSearchPaper(new Event('delete'), id)
}

const confirmAddSearchCategory = async () => {
  const name = addingSearchCategoryName.value.trim()
  if (!name) {
    addingSearchCategory.value = false
    return
  }
  
  try {
    await api.createSearchCategory({ name })
    await fetchSearchCategories()
  } catch (err) {
    console.error('Failed to add search category:', err)
    alert('添加分类失败')
  }
  addingSearchCategory.value = false
  addingSearchCategoryName.value = ''
}

const selectSearchCategory = async (id: string) => {
  if (sidebarMode.value === 'ieee') setSidebarMode('library')
  selectedSearchCategory.value = id
  selectedCategory.value = null
  persistLibraryView({ kind: 'search_category', id })
  clearSelection()
  loadingSearchPapers.value = true
  searchCategoryPapers.value = []

  try {
    const res = await api.getSearchCategoryPapers(id)
    searchCategoryPapers.value = res.papers || []
  } catch (err) {
    console.error('Failed to load search category papers:', err)
    searchCategoryPapers.value = []
  } finally {
    loadingSearchPapers.value = false
  }
}

const restorePersistedLibraryView = async () => {
  const view = readPersistedLibraryView()
  if (!view) return

  if (view.kind === 'ieee_journal') {
    if (ieeeJournalPreferences.value.journals.some(journal => journal.id === view.id)) {
      selectedIeeeJournalId.value = view.id
      sidebarMode.value = 'ieee'
      return
    }
    persistLibraryView({ kind: 'category', id: null })
  } else if (view.kind === 'search_category') {
    if (searchCategories.value.some(category => category.id === view.id)) {
      await selectSearchCategory(view.id)
      return
    }
    persistLibraryView({ kind: 'category', id: null })
  } else {
    selectedSearchCategory.value = null
    selectedCategory.value = view.id && !categories.value.some(category => category.id === view.id) && view.id !== '__uncategorized'
      ? null
      : view.id
    sidebarMode.value = 'library'
    localStorage.setItem('yarc_category', selectedCategory.value || '')
    return
  }

  selectedSearchCategory.value = null
  selectedCategory.value = null
  sidebarMode.value = 'library'
}

const showSearchPaperPopup = (paper: any) => {
  selectedSearchPaper.value = paper
  showSearchPaperDetail.value = true
}
</script>

<template>
  <div class="app-layout">
    <!-- ── Header ─────────────────────────────────────────────────────────── -->
    <header v-if="!headerMerged" class="app-header">
      <div class="header-left">
        <button class="icon-btn" title="侧栏 (Ctrl+B)" @click="isMobile ? (mobileSidebar = !mobileSidebar) : toggleSidebarPanel()">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h18M3 6h18M3 18h18"/></svg>
        </button>
        <span class="brand">YARC</span>
      </div>

      <div class="header-center">
        <TopSearchBar
          ref="topSearchRef"
          @select="handleSearchSelect"
          @save="handleSearchSave"
          @importPdf="handleSearchImportPdf"
          @readPdf="openTemporaryPdf"
        />
      </div>

      <div class="header-right">
        <button v-if="hasPaper" class="icon-btn" @click="backToLibrary" title="返回文献列表">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>
        </button>
        <button class="icon-btn" @click="openUpload" title="上传 PDF">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        </button>
        <button class="icon-btn" @click="toggleThemeAnimated()" :title="theme.mode === 'light' ? '暗色模式' : '浅色模式'">
          <svg v-if="theme.mode === 'light'" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
          <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>
        </button>
        <button class="icon-btn chat-toggle" :class="{ active: chatOpen }" @click="isMobile ? (mobileChat = !mobileChat) : toggleChatPanel()" title="AI 对话 (Ctrl+Alt+B)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
        </button>
      </div>
    </header>

    <!-- ── Body ────────────────────────────────────────────────────────────── -->
    <div class="app-body" :class="{ 'has-rail': !isMobile }">
      <AppRail
        v-if="!isMobile"
        :items="railItems"
        :active="railDisplayActive"
        :panel-open="railPanelOpen"
        :sub-label="railSubLabel"
        :brand="headerMerged"
        @select="onRailSelect"
        @brand="onRailSelect('library')"
      />
      <div v-if="isMobile && mobileSidebar" class="mobile-overlay" @click="mobileSidebar = false" />

      <!-- Left side: category page or notes page -->
      <aside
        v-show="isMobile ? mobileSidebar : true"
        class="app-sidebar"
        :class="{ 'mobile-drawer': isMobile, closed: !isMobile && !sidebarOpen }"
        :style="!isMobile ? { width: sidebarWidth + 'px', minWidth: sidebarWidth + 'px' } : {}"
        :inert="!isMobile && !sidebarOpen"
        :aria-hidden="!isMobile && !sidebarOpen"
      >
        <Transition name="sidebar-panel">
        <section v-if="isProjectMode && !isProjectWorkspace" key="project-navigation-panel" class="side-panel category-panel">
          <ProjectNavigation :workspace="false" :embedded="true" />
        </section>
        <section v-else-if="!hasPaper || isTemporaryReader" :key="isProjectWorkspace ? `project-workspace-${projectWorkspaceId}` : 'workspace-navigation-panel'" class="side-panel category-panel">
          <div v-if="isProjectWorkspace" class="side-header project-workspace-header">
            <div class="project-workspace-switcher">
              <button class="project-back-btn" title="返回项目列表" @click="router.push('/projects')">←</button>
              <strong class="project-workspace-title">{{ projectsStore.currentProject?.name || '项目' }}</strong>
            </div>
            <div class="project-workspace-header-actions">
              <button class="side-mini-btn project-settings-button" title="项目设置" @click="router.push(`/projects/${projectWorkspaceId}/settings`)">设置</button>
              <button class="side-mini-btn" :disabled="filesLoading" @click="loadWorkspaceFiles()">刷新</button>
            </div>
          </div>
          <div v-else class="side-header">
            <h2>{{ sidebarMode === 'files' ? '文件' : sidebarMode === 'settings' ? '设置' : '文献库' }}</h2>
            <button v-if="sidebarMode === 'files'" class="side-mini-btn" :disabled="filesLoading" @click="loadWorkspaceFiles()">刷新</button>
          </div>
          <!-- Desktop: these live in the global rail. -->
          <nav v-if="isProjectWorkspace && isMobile" class="project-file-tabs" aria-label="项目工作区视图">
            <button :class="{ active: projectPanel === 'files' }" @click="projectPanel = 'files'; closeProjectHistoryCompare()">文件</button>
            <button :class="{ active: projectPanel === 'git' }" @click="projectPanel = 'git'; closeProjectHistoryCompare()">Git</button>
            <button :class="{ active: projectPanel === 'history' }" @click="projectPanel = 'history'">历史</button>
          </nav>

          <div v-show="sidebarMode === 'library' || sidebarMode === 'ieee'" key="m-library" class="category-list" @contextmenu="openContextMenu($event)" @click="onCategoryListBlankClick">
            <div class="section-divider">
              <span class="divider-text">文献库</span>
              <button class="add-search-cat-btn" @click.stop="addingToParentId = null" title="新建分类">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                  <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
            </div>

            <button class="category-item" :class="{ active: sidebarMode !== 'ieee' && !selectedCategory && !selectedSearchCategory }" @click="selectCategory(null)" @contextmenu="openContextMenu($event)">
              <span class="cat-spacer" />
              <span class="cat-name">全部</span>
              <span class="cat-count">{{ paperStore.total || paperStore.papers.length }}</span>
            </button>

            <!-- Inline add input for top-level -->
            <div v-if="addingToParentId === null && !contextMenu.visible" class="category-item adding-row">
              <span class="cat-spacer" />
              <input
                v-model="addingCategoryName"
                class="cat-rename-input"
                placeholder="分类名称…"
                @keydown.enter="confirmAddCategory"
                @keydown.escape="addingToParentId = '__hidden'"
                @blur="confirmAddCategory"
                autofocus
              />
            </div>
            <template v-for="cat in treeCategories" :key="cat.id">
              <div class="category-node">
                <div
                  class="category-item"
                  :class="{ active: sidebarMode !== 'ieee' && selectedCategory === cat.id }"
                  @click="cat.children.length ? toggleCategoryExpand(cat.id) : selectCategory(cat.id)"
                  @contextmenu="openContextMenu($event, cat)"
                >
                  <span v-if="cat.children.length" class="cat-toggle">
                    {{ expandedCategories[cat.id] ? '▾' : '▸' }}
                  </span>
                  <span v-else class="cat-spacer" />
                  <template v-if="renamingCategoryId === cat.id">
                    <input
                      v-model="renamingValue"
                      class="cat-rename-input"
                      @keydown.enter="confirmRename"
                      @keydown.escape="renamingCategoryId = null"
                      @blur="confirmRename"
                      @click.stop
                      autofocus
                    />
                  </template>
                  <template v-else>
                    <span class="cat-name" @click.stop="selectCategory(cat.id)">{{ cat.name }}</span>
                    <span class="cat-count">{{ cat.children.length ? categoryDescendantIds(cat.id).reduce((s, id) => s + (categories.find(c => c.id === id)?._count?.papers || 0), 0) : cat.paperCount }}</span>
                  </template>
                </div>
                <!-- Inline add input for child -->
                <div v-if="addingToParentId === cat.id" class="category-children">
                  <div class="category-item child adding-row">
                    <span class="cat-spacer" />
                    <input
                      v-model="addingCategoryName"
                      class="cat-rename-input"
                      placeholder="子分类名称…"
                      @keydown.enter="confirmAddCategory"
                      @keydown.escape="addingToParentId = '__hidden'"
                      @blur="confirmAddCategory"
                      autofocus
                    />
                  </div>
                </div>
                <div v-if="cat.children.length && expandedCategories[cat.id]" class="category-children">
                  <div
                    v-for="child in cat.children"
                    :key="child.id"
                    class="category-item child"
                    :class="{ active: sidebarMode !== 'ieee' && selectedCategory === child.id }"
                    @click="selectCategory(child.id)"
                    @contextmenu="openContextMenu($event, child)"
                  >
                    <span class="cat-spacer" />
                    <template v-if="renamingCategoryId === child.id">
                      <input
                        v-model="renamingValue"
                        class="cat-rename-input"
                        @keydown.enter="confirmRename"
                        @keydown.escape="renamingCategoryId = null"
                        @blur="confirmRename"
                        @click.stop
                        autofocus
                      />
                    </template>
                    <template v-else>
                      <span class="cat-name">{{ child.name }}</span>
                      <span class="cat-count">{{ child.paperCount }}</span>
                    </template>
                  </div>
                </div>
              </div>
            </template>
            <button
              v-if="uncategorizedCount"
              class="category-item"
              :class="{ active: sidebarMode !== 'ieee' && selectedCategory === '__uncategorized' }"
              @click="selectCategory('__uncategorized')"
            >
              <span class="cat-spacer" />
              <span class="cat-name">未分类</span>
              <span class="cat-count">{{ uncategorizedCount }}</span>
            </button>
            
            <!-- Search Categories Section -->
            <div class="search-categories-section">
              <div class="section-divider">
                <span class="divider-text">搜索收藏</span>
                <button class="add-search-cat-btn" @click.stop="startAddSearchCategory" title="添加搜索分类">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </button>
              </div>
              
              <!-- Inline add input for search category -->
              <div v-if="addingSearchCategory" class="category-item adding-row">
                <span class="cat-spacer" />
                <input
                  v-model="addingSearchCategoryName"
                  class="cat-rename-input"
                  placeholder="分类名称…"
                  @keydown.enter="confirmAddSearchCategory"
                  @keydown.escape="addingSearchCategory = false"
                  @blur="confirmAddSearchCategory"
                  autofocus
                />
              </div>
              
              <div v-for="cat in searchCategories" :key="cat.id" class="search-category-item">
                <div
                  class="category-item"
                  :class="{ active: sidebarMode !== 'ieee' && selectedSearchCategory === cat.id }"
                  @click="selectSearchCategory(cat.id)"
                  @contextmenu="openSearchCategoryContextMenu($event, cat)"
                >
                  <span class="cat-spacer" />
                  <span class="cat-name">{{ cat.name }}</span>
                  <span class="cat-count">{{ cat.papers?.length || 0 }}</span>
                </div>
              </div>
            </div>

            <div class="search-categories-section ieee-journals-section">
              <div class="section-divider">
                <span class="divider-text">期刊浏览</span>
                <button class="add-search-cat-btn" title="添加 IEEE 期刊" @click.stop="showIeeeJournalDialog = true; ieeeJournalError = ''">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                </button>
              </div>
              <div v-if="ieeeJournalLoading" class="side-empty">正在加载期刊…</div>
              <div v-else-if="ieeeJournalError" class="side-empty error-text">{{ ieeeJournalError }}</div>
              <template v-else>
                <button
                  v-for="journal in ieeeJournalPreferences.journals"
                  :key="journal.id"
                  class="category-item"
                  :class="{ active: sidebarMode === 'ieee' && selectedIeeeJournalId === journal.id }"
                  @click="openIeeeJournal(journal.id)"
                  @contextmenu="openIeeeJournalContextMenu($event, journal)"
                >
                  <span class="cat-spacer" />
                  <span class="cat-name">{{ journal.displayName }}</span>
                </button>
                <div v-if="!ieeeJournalPreferences.journals.length" class="side-empty">点击 + 添加 IEEE 期刊</div>
              </template>
            </div>
          </div>

          <div
            v-show="sidebarMode === 'files' && (!isProjectWorkspace || projectPanel === 'files')"
            key="m-files"
            class="category-list files-inline-list"
            :class="{ 'root-drop-target': workspaceRootDropActive }"
            @contextmenu.prevent="openFileContextMenu($event, null)"
            @dragover="handleWorkspaceRootDragOver"
            @dragleave="handleWorkspaceRootDragLeave"
            @drop="handleWorkspaceRootDrop"
          >
            <div class="section-divider">
              <span class="divider-text">{{ isProjectWorkspace ? `${projectDirectoryLabel}/` : 'data/' }}</span>
              <button class="add-search-cat-btn" :disabled="!selectedWorkspacePath" @click.stop="revealWorkspaceFileInTree" title="在文件树中定位当前文件" aria-label="定位当前文件">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="1.5" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
                </svg>
              </button>
              <button class="add-search-cat-btn" @click.stop="collapseWorkspaceTree" title="全部折叠" aria-label="全部折叠">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="m7 20 5-5 5 5" /><path d="m7 4 5 5 5-5" />
                </svg>
              </button>
              <button class="add-search-cat-btn" :disabled="workspaceUploading" @click.stop="openWorkspaceUploadPicker('')" title="上传文件">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              </button>
            </div>
            <input ref="workspaceUploadInput" class="visually-hidden-input" type="file" multiple @change="handleWorkspaceUploadInput" />
            <div v-if="filesLoading && !workspaceFilesLoaded" class="side-empty">正在加载文件…</div>
            <div v-else-if="filesError && !workspaceFiles.length" class="side-empty error-text">{{ filesError }}</div>
            <template v-else>
              <!-- Keep the tree (and its scroll position) mounted while uploading. -->
              <div v-if="workspaceUploading" class="side-empty">正在上传文件…</div>
              <div v-if="filesError" class="side-empty error-text">{{ filesError }}</div>
              <div v-if="workspaceTreeFromCache" class="side-empty workspace-offline-tree-note">离线模式：显示最近缓存的文件列表</div>
              <FileFilter
                v-if="workspaceFiles.length"
                v-model:query="fileFilterQuery"
                :files="quickOpenFiles"
                :recent="quickOpenRecent"
                :loading="quickOpenLoading"
                :selected-path="selectedWorkspacePath"
                @activate="activateFileFilter"
                @select="selectFileFilterItem"
              />
              <div v-if="!workspaceFiles.length" class="side-empty">暂无文件</div>
              <!-- Hidden (not unmounted) while filtering, to keep expansion and scroll. -->
              <FileTree
                v-if="filesVisited"
                v-show="!fileFilterQuery.trim()"
                ref="fileTreeRef"
                :nodes="workspaceFiles"
                :selected-path="selectedWorkspacePath"
                :expansion-scope="projectWorkspaceId ? `project:${projectWorkspaceId}` : undefined"
                :creating-parent-path="creatingParentPath"
                :creating-type="creatingType"
                :loading-paths="workspaceDirectoryLoading"
                @select="selectWorkspaceFile"
                @context-menu="openFileContextMenu"
                @rename="handleTreeRename"
                @create="handleCreate"
                @cancel-create="cancelCreate"
                @move="moveWorkspaceNode"
                @upload="(targetDirPath, files) => uploadWorkspaceFiles(files, targetDirPath)"
                @expand="loadWorkspaceDirectory"
              />
            </template>
          </div>

          <div v-if="isProjectWorkspace && projectPanel !== 'files'" :key="`m-project-tools-${projectPanel}`" class="project-sidebar-tools">
            <ProjectWorkspaceTools
              :key="`${projectWorkspaceId}-${projectPanel}`"
              :project-id="projectWorkspaceId"
              :mode="projectPanel === 'git' ? 'git' : 'history'"
              :selected-path="selectedWorkspacePath"
              @open-file="(path) => { projectPanel = 'files'; void openWorkspaceFileReference(path) }"
              @compare-history="openProjectHistoryCompare"
            />
          </div>

          <div v-show="sidebarMode === 'settings'" key="m-settings" class="category-list settings-inline-list">
            <button
              v-for="section in settingsSections"
              :key="section.id"
              class="category-item"
              :class="{ active: settingsSection === section.id }"
              @click="openSettingsSection(section.id)"
            >
              <span class="settings-item-icon" aria-hidden="true">{{ section.icon }}</span>
              <span class="cat-name">{{ section.label }}</span>
              <svg class="settings-item-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          </div>

          <!-- Context menu -->
          <Teleport to="body">
            <div
              v-if="contextMenu.visible"
              class="cat-context-menu"
              :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }"
              @click.stop
            >
              <button v-if="!contextMenu.isChild" class="ctx-item" @click="contextAddChild">📂 {{ contextMenu.isBlank ? '添加分类' : '添加子分类' }}</button>
              <template v-if="!contextMenu.isBlank">
                <button class="ctx-item" @click="contextRename">✏️ 重命名</button>
                <div class="ctx-sep" />
                <button class="ctx-item danger" @click="contextDelete">🗑️ 删除</button>
              </template>
            </div>
          </Teleport>

          <!-- IEEE journal context menu -->
          <Teleport to="body">
            <div
              v-if="ieeeJournalContextMenu.visible"
              class="cat-context-menu"
              :style="{ left: ieeeJournalContextMenu.x + 'px', top: ieeeJournalContextMenu.y + 'px' }"
              @click.stop
            >
              <button class="ctx-item" @click="startEditingIeeeJournal">✏️ 编辑期刊信息</button>
              <div class="ctx-sep" />
              <button class="ctx-item danger" @click="deleteIeeeJournal">🗑️ 删除期刊</button>
            </div>
          </Teleport>

          <!-- Search category context menu -->
          <Teleport to="body">
            <div
              v-if="searchCategoryContextMenu.visible"
              class="cat-context-menu"
              :style="{ left: searchCategoryContextMenu.x + 'px', top: searchCategoryContextMenu.y + 'px' }"
              @click.stop
            >
              <button class="ctx-item danger" @click="deleteSearchCategoryFromMenu">🗑️ 删除搜索分类</button>
            </div>
          </Teleport>

          <!-- Paper context menu -->
          <Teleport to="body">
            <div
              v-if="paperContextMenu.visible"
              class="cat-context-menu paper-ctx"
              :style="{ left: paperContextMenu.x + 'px', top: paperContextMenu.y + 'px' }"
              @click.stop
              @mouseleave="scheduleClosePicker"
            >
              <button class="ctx-item" @click="paperCmiViewDetails">📄 查看详细信息</button>
              <button class="ctx-item" @click="paperCmiAiSummary()">🤖 生成总结笔记</button>
              <button class="ctx-item" @click="paperCmiReparse">↻ 重新解析</button>
              <button
                class="ctx-item has-sub"
                @mouseenter="onCategoryPickerHover($event)"
                @click="onCategoryPickerHover($event)"
              >📂 加入分类 ▸</button>
              <div class="ctx-sep" />
              <button class="ctx-item danger" @click="paperCmiDelete">🗑️ 删除</button>
            </div>

            <!-- Category flyout -->
            <div
              v-if="paperCategoryPicker"
              class="cat-context-menu ctx-flyout"
              :style="{ left: flyoutPos.x + 'px', top: flyoutPos.y + 'px' }"
              @click.stop
              @mouseenter="onFlyoutEnter"
              @mouseleave="onFlyoutLeave"
            >
              <button class="ctx-item" @click="assignPaperCategory(null)">⊘ 移除分类</button>
              <template v-for="cat in treeCategories" :key="cat.id">
                <button
                  class="ctx-item"
                  :class="{ 'has-sub': cat.children.length }"
                  @mouseenter="cat.children.length ? onSubCategoryHover($event, cat.id) : (subFlyoutCategoryId = null)"
                  @click="assignPaperCategory(cat.id)"
                >{{ cat.name }}{{ cat.children.length ? ' ▸' : '' }}</button>
              </template>
            </div>

            <!-- Subcategory flyout -->
            <div
              v-if="subFlyoutCategoryId"
              class="cat-context-menu ctx-flyout"
              :style="{ left: subFlyoutPos.x + 'px', top: subFlyoutPos.y + 'px' }"
              @click.stop
              @mouseenter="onFlyoutEnter"
              @mouseleave="onFlyoutLeave"
            >
              <button
                v-for="child in (treeCategories.find(c => c.id === subFlyoutCategoryId)?.children || [])"
                :key="child.id"
                class="ctx-item"
                @click="assignPaperCategory(child.id)"
              >└ {{ child.name }}</button>
            </div>
          </Teleport>

          <!-- Search paper context menu -->
          <Teleport to="body">
            <div
              v-if="searchPaperContextMenu.visible"
              class="cat-context-menu paper-ctx"
              :style="{ left: searchPaperContextMenu.x + 'px', top: searchPaperContextMenu.y + 'px' }"
              @click.stop
            >
              <button class="ctx-item" @click="viewSearchPaperFromMenu">📄 查看详细信息</button>
              <button class="ctx-item" :disabled="!searchPaperFromMenu?.url" @click="openSearchPaperSourceFromMenu">↗ 前往原文</button>
              <div class="ctx-sep" />
              <button class="ctx-item danger" @click="deleteSearchPaperFromMenu">🗑️ 从收藏中删除</button>
            </div>
          </Teleport>

          <!-- File context menu -->
          <Teleport to="body">
            <div
              v-if="fileContextMenu.visible"
              class="cat-context-menu"
              :style="{ left: fileContextMenu.x + 'px', top: fileContextMenu.y + 'px' }"
              @click.stop
              @contextmenu.prevent
            >
              <button class="ctx-item" :disabled="!canCreateInFileContext()" @click="fileCtxNewFolder">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>
                新建文件夹
              </button>
              <button class="ctx-item" :disabled="!canCreateInFileContext()" @click="fileCtxNewFile">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>
                新建文件
              </button>
              <button class="ctx-item" :disabled="!canCreateInFileContext() || workspaceUploading" @click="fileCtxUpload">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                上传文件
              </button>
              <template v-if="fileContextMenu.node">
                <div class="ctx-sep" />
                <button class="ctx-item" :disabled="fileContextMenu.node.readonly" @click="fileCtxRename">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                  重命名
                </button>
                <button v-if="fileContextMenu.node.type === 'file'" class="ctx-item" @click="fileCtxDownload">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  下载
                </button>
                <div class="ctx-sep" />
                <button class="ctx-item danger" :disabled="fileContextMenu.node.readonly" @click="fileCtxDelete">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                  删除
                </button>
              </template>
            </div>
          </Teleport>

          <div v-if="!isProjectMode && isMobile" class="side-bottom">
            <button v-if="sidebarMode !== 'library' && sidebarMode !== 'ieee'" class="settings-link" @click="setSidebarMode('library')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
              <span>文献库</span>
            </button>
            <button v-if="sidebarMode !== 'files' || isProjectWorkspace" class="settings-link" :class="{ active: isProjectWorkspace }" @click="setSidebarMode('files')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
              </svg>
              <span>文件</span>
            </button>
            <button v-if="!isProjectWorkspace && sidebarMode !== 'projects'" class="settings-link" @click="setSidebarMode('projects')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
              <span>项目</span>
            </button>
            <button v-if="sidebarMode !== 'settings'" class="settings-link" @click="setSidebarMode('settings')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
              <span>设置</span>
            </button>
          </div>
        </section>

        <section v-else key="notes-panel" class="side-panel notes-panel">
          <div class="side-header notes-side-header">
            <h2>笔记</h2>
            <div class="note-count">{{ sortedNotes.length }} 条</div>
          </div>

          <div class="note-paper-title">{{ activePaper?.title }}</div>

          <div class="notes-list">
            <div v-if="noteStore.loading" class="side-empty">正在加载笔记…</div>
            <div
              v-for="note in sortedNotes"
              :key="note.id"
              role="button"
              tabindex="0"
              class="note-card"
              @click="onNoteClick(note)"
              @keydown.enter.prevent="onNoteClick(note)"
              @keydown.space.prevent="onNoteClick(note)"
            >
              <template v-if="editingNoteId !== note.id">
                <div class="note-head">
                  <span class="note-tag">{{ note.kind === 'highlight' ? '高亮' : note.kind === 'summary' ? '总结' : '笔记' }}{{ note.pageNumber ? ` · 第${note.pageNumber}页` : '' }}</span>
                  <span class="note-actions">
                    <button @click="startEditNote($event, note)">编辑</button>
                    <button class="danger" @click="deleteNote($event, note.id)">删除</button>
                  </span>
                </div>
                <blockquote v-if="note.highlightText" class="note-quote">{{ note.highlightText }}</blockquote>
                <MarkdownContent class="note-content" :content="note.content || (note.kind === 'highlight' ? '高亮' : '')" />
              </template>
              <template v-else>
                <textarea v-model="editingNoteContent" class="note-edit" rows="12" @click.stop @keydown.enter.stop />
                <div class="note-edit-actions">
                  <button class="save-note-btn" @click="saveEditNote($event)">保存</button>
                  <button class="cancel-note-btn" @click="cancelEditNote($event)">取消</button>
                </div>
              </template>
            </div>
            <div v-if="!noteStore.loading && !sortedNotes.length" class="side-empty">这篇文献还没有笔记</div>
          </div>

          <div class="note-input">
            <textarea v-model="notesDraft" rows="3" placeholder="给这篇文献添加笔记…" />
            <button :disabled="!notesDraft.trim()" @click="createSideNote">保存笔记</button>
          </div>
        </section>
        </Transition>
        <div v-if="isProjectMode && isMobile" class="side-bottom project-route-bottom">
          <button class="settings-link" @click="router.push('/')">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
            <span>文献库</span>
          </button>
          <button class="settings-link" @click="router.push('/files')">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
            <span>文件</span>
          </button>
          <button class="settings-link" @click="router.push('/settings')">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 1 .33 1.82l.06.06a2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 1 17 19.4a1.65 1.65 0 0 1-1.82.33A1.65 1.65 0 0 1 14 21v.09A2 2 0 0 1 12 23a2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 1 9 19.4a1.65 1.65 0 0 1-1.82.33A2 2 0 0 1 4.35 17.2l.06-.06A1.65 1.65 0 0 1 4.68 15 1.65 1.65 0 0 1 3 14H2.91A2 2 0 0 1 1 12a2 2 0 0 1 2-2h.09A1.65 1.65 0 0 1 4.6 9a1.65 1.65 0 0 1-.33-1.82l.06-.06A2 2 0 0 1 7.16 4.3l.06.06A1.65 1.65 0 0 1 9 4.68 1.65 1.65 0 0 1 10 3.09V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09A1.65 1.65 0 0 1 15 4.6a1.65 1.65 0 0 1 1.82-.33l.06-.06A2 2 0 0 1 19.71 7l-.06.06A1.65 1.65 0 0 1 19.4 9 1.65 1.65 0 0 1 21 10.09V10a2 2 0 0 1 2 2v.09A1.65 1.65 0 0 1 21 14h-.09A1.65 1.65 0 0 1 19.4 15z"/></svg>
            <span>设置</span>
          </button>
        </div>
      </aside>

      <div v-if="!isMobile && sidebarOpen" class="resizer side-resizer" :class="{ active: resizing === 'left' }" @mousedown="startResize('left', $event)" />

      <!-- Center: paper list page or PDF page -->
      <main class="app-main">
        <WorkbenchTabs
          v-if="workbenchTabsVisible || headerMerged"
          :papers="paperWorkbenchTabs"
          :files="fileWorkbenchTabs"
          @select="onWorkbenchTabSelect"
          @close="closeWorkbenchTab"
        >
          <template v-if="workspaceToolbarFile" #actions>
            <span
              v-if="workspaceIsOfflineCopy"
              class="tab-tool-flag"
              role="img"
              aria-label="离线副本"
              :title="workspaceOfflineCachedAt ? `离线副本 · 缓存于 ${workspaceOfflineCachedAt}` : '离线副本 · 正在使用本地缓存'"
            ><ToolIcon name="offline" :size="14" /></span>
            <span v-if="workspaceToolbarFile.readonly" class="tab-tool-flag" role="img" aria-label="受保护" title="受保护：只读"><ToolIcon name="lock" :size="14" /></span>
            <span v-if="!workspaceToolbarFile.editable && workspaceFileSize" class="tab-tool-info" :title="workspaceToolbarFile.path">{{ workspaceFileSize }}</span>
            <template v-if="workspaceToolbarFile.editable && !workspaceContentLoading">
              <!-- Placed before the mode buttons so they stay put when it appears. -->
              <button
                v-if="markdownIsSplit"
                type="button"
                class="tab-tool-btn"
                title="交换编辑区和预览区位置"
                aria-label="交换编辑区和预览区位置"
                @click="animateLayout(swapMarkdownSplitPanes)"
              ><ToolIcon name="swap" /></button>
              <div v-if="workspaceIsMarkdown" class="tab-tool-segment" role="tablist" aria-label="Markdown 显示模式">
                <button
                  v-for="item in markdownViewModes"
                  :key="item.mode"
                  type="button"
                  role="tab"
                  class="tab-tool-btn"
                  :class="{ active: markdownViewMode === item.mode }"
                  :aria-selected="markdownViewMode === item.mode"
                  :aria-label="item.label"
                  :title="item.title"
                  @click="animateLayout(() => setMarkdownViewMode(item.mode))"
                ><ToolIcon :name="item.icon" /></button>
              </div>
              <div v-else-if="workspaceIsHtml" class="tab-tool-segment" role="group" aria-label="HTML 显示模式">
                <button
                  type="button"
                  class="tab-tool-btn labeled"
                  :class="{ active: !htmlPreviewOpen }"
                  :aria-pressed="!htmlPreviewOpen"
                  aria-label="源码"
                  title="查看 HTML 源码"
                  @click="htmlPreviewOpen = false"
                ><ToolIcon name="edit" /><span>源码</span></button>
                <button
                  type="button"
                  class="tab-tool-btn labeled"
                  :class="{ active: htmlPreviewOpen }"
                  :aria-pressed="htmlPreviewOpen"
                  aria-label="预览"
                  title="静态预览 HTML（不运行 JavaScript）"
                  @click="htmlPreviewOpen = true"
                ><ToolIcon name="preview" /><span>预览</span></button>
              </div>
              <button
                v-if="workspaceIsMarkdown"
                type="button"
                class="tab-tool-btn"
                :class="{ active: focusMode }"
                :aria-pressed="focusMode"
                :title="focusMode ? '退出专注模式（恢复侧栏和对话）' : '专注模式：收起侧栏和对话'"
                aria-label="专注模式"
                @click="toggleFocusMode"
              ><ToolIcon name="focus" /></button>
              <div v-if="workspaceIsLatex" class="tab-tool-menu" @click.stop>
                <button
                  type="button"
                  class="tab-tool-btn"
                  :class="{ active: latexLayoutMenuOpen || focusMode }"
                  title="布局：分栏 / 仅编辑器 / 仅 PDF / 专注模式"
                  aria-label="布局"
                  aria-haspopup="menu"
                  :aria-expanded="latexLayoutMenuOpen"
                  @click="latexLayoutMenuOpen = !latexLayoutMenuOpen"
                ><ToolIcon name="split" /></button>
                <Transition name="popover">
                <div v-if="latexLayoutMenuOpen" class="tab-tool-popover" role="menu" @keydown.escape="latexLayoutMenuOpen = false">
                  <button
                    v-for="option in ([
                      { view: 'split', label: '分栏', hint: '编辑器 + PDF' },
                      { view: 'editor', label: '仅编辑器', hint: '隐藏 PDF' },
                      { view: 'pdf', label: '仅 PDF', hint: '在 PDF 中反向定位时回到分栏' },
                    ] as const)"
                    :key="option.view"
                    type="button"
                    role="menuitemradio"
                    class="tab-tool-option"
                    :class="{ active: latexView === option.view }"
                    :aria-checked="latexView === option.view"
                    :disabled="option.view !== 'editor' && !workspaceCanCompileLatex"
                    @click="setLatexView(option.view)"
                  ><span>{{ option.label }}</span><small>{{ option.hint }}</small></button>
                  <div class="tab-tool-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    class="tab-tool-option"
                    :disabled="latexView !== 'split'"
                    @click="latexLayoutMenuOpen = false; animateLayout(swapLatexSplitPanes)"
                  ><span>交换左右位置</span><small>当前编辑器在{{ latexSplitEditorFirst ? '左' : '右' }}侧</small></button>
                  <button
                    type="button"
                    role="menuitem"
                    class="tab-tool-option"
                    :disabled="latexView !== 'split' || latexSplitRatio === null"
                    @click="latexLayoutMenuOpen = false; animateLayout(resetLatexSplitRatio)"
                  ><span>按行宽自动分配宽度</span><small>{{ latexSplitRatio === null ? '当前已是自动' : '也可双击分隔条' }}</small></button>
                  <div
                    class="tab-tool-stepper"
                    role="group"
                    aria-label="正文最大行宽"
                    :title="theme.editor.lineWrap ? '每行最多字符数；超过上限再加即不限（按编辑区宽度折行）。设置 → 编辑器可精细调整' : '需在设置中开启自动换行'"
                  >
                    <span>正文行宽</span>
                    <button
                      type="button"
                      class="tab-tool-step"
                      aria-label="缩短正文行宽"
                      :disabled="!theme.editor.lineWrap || theme.editor.proseMaxLineWidth === PROSE_MAX_LINE_WIDTH_RANGE.min"
                      @click="stepProseLineWidth(-1)"
                    >−</button>
                    <output>{{ theme.editor.proseMaxLineWidth ? `${theme.editor.proseMaxLineWidth} 字符` : '不限' }}</output>
                    <button
                      type="button"
                      class="tab-tool-step"
                      aria-label="加宽正文行宽"
                      :disabled="!theme.editor.lineWrap || !theme.editor.proseMaxLineWidth"
                      @click="stepProseLineWidth(1)"
                    >+</button>
                  </div>
                  <div class="tab-tool-sep" />
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    class="tab-tool-option"
                    :class="{ active: focusMode }"
                    :aria-checked="focusMode"
                    @click="toggleFocusMode"
                  ><span>专注模式</span><small>{{ focusMode ? '退出并恢复侧栏和对话' : '收起侧栏和对话' }}</small></button>
                </div>
                </Transition>
              </div>
              <template v-if="workspaceIsLatex && latexBuildVisible">
                <select
                  v-model="latexEngine"
                  class="tab-tool-select"
                  :disabled="latexBuildBusy"
                  aria-label="LaTeX 编译引擎"
                  title="LaTeX 编译引擎"
                >
                  <option value="xelatex">XeLaTeX</option>
                  <option value="pdflatex">pdfLaTeX</option>
                  <option value="lualatex">LuaLaTeX</option>
                </select>
                <button
                  type="button"
                  class="tab-tool-btn labeled"
                  :disabled="latexBuildBusy || !workspaceCanCompileLatex"
                  title="重新编译当前 LaTeX 文件 (Ctrl+Enter)"
                  @click="rebuildLatex"
                ><ToolIcon name="refresh" :size="13" :class="{ 'tab-tool-spin': latexBuildBusy }" /><span>{{ latexBuildBusy ? '编译中…' : '重新编译' }}</span></button>
                <button
                  v-if="latexBuildStatus.active"
                  type="button"
                  class="tab-tool-btn labeled danger"
                  title="取消当前编译"
                  @click="cancelLatexBuild"
                ><ToolIcon name="stop" :size="13" /><span>取消</span></button>
                <button
                  v-if="latexBuildStatus.completed && latexBuildStatus.synctexAvailable"
                  type="button"
                  class="tab-tool-btn labeled"
                  title="将当前编辑器位置定位到 PDF"
                  @click="locateLatexSource"
                ><ToolIcon name="locate" :size="13" /><span>定位</span></button>
              </template>
            </template>
            <button
              v-if="workspaceIsLatex && !workspaceContentLoading"
              type="button"
              class="tab-tool-btn labeled"
              :class="{ active: latexEntryPath && latexBuildVisible, primary: !latexEntryPath }"
              :disabled="!workspaceCanCompileLatex"
              :aria-pressed="latexEntryPath ? latexBuildVisible : undefined"
              :title="latexPdfToggleTitle"
              @click="animateLayout(toggleLatexBuild)"
            ><ToolIcon :name="latexEntryPath ? 'panel-right' : 'play'" :size="13" /><span>{{ latexPdfToggleLabel }}</span></button>
            <button
              v-if="!workspaceCanEdit"
              type="button"
              class="tab-tool-btn"
              :disabled="workspaceOpeningSystem"
              :title="workspaceOpeningSystem ? '打开中…' : '用系统应用打开'"
              aria-label="用系统应用打开"
              @click="openWorkspaceFileWithSystemApp(workspaceToolbarFile)"
            ><ToolIcon name="external" /></button>
          </template>
          <template v-if="headerMerged" #global>
            <!-- Import / summary progress (paper search itself is in Ctrl+P / Ctrl+K). -->
            <div ref="taskStatusSlot" class="strip-task-status" />
            <!-- Top right, like the old top bar: when the docked chat is open its
                 own close button sits in the same corner. -->
            <button
              type="button"
              class="tab-tool-btn strip-chat-toggle"
              :class="{ active: chatOpen }"
              :aria-pressed="chatOpen"
              aria-label="AI 对话"
              title="AI 对话 (Ctrl+Alt+B)"
              @click="toggleChatPanel()"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
            </button>
          </template>
        </WorkbenchTabs>
        <div class="app-main-view">
        <Transition name="workspace-view">
          <ProjectsPage v-if="route.name === 'projects'" key="projects-view" embedded />
          <ProjectSettingsPage v-else-if="route.name === 'project-settings'" :key="`project-settings-${String(route.params.id || '')}`" embedded />
        </Transition>
          <div
            class="app-main-workbench"
            :class="{ 'pdf-reader-background': !workbenchViewVisible }"
            :inert="!workbenchViewVisible"
            :aria-hidden="!workbenchViewVisible"
          >
          <PdfViewer
            v-for="tab in readerTabs"
            :key="tab.paper.id"
            :ref="(viewer) => setPdfViewer(tab.paper.id, viewer)"
            class="persistent-pdf-reader"
            :class="{ 'pdf-reader-background': !hasPaper || tab.paper.id !== activePaperId }"
            :inert="!hasPaper || tab.paper.id !== activePaperId"
            :aria-hidden="!hasPaper || tab.paper.id !== activePaperId"
            :active="workbenchViewVisible && hasPaper && tab.paper.id === activePaperId"
            :paper="tab.paper"
            :source-url="tab.temporaryPdfUrl"
            @back="backToLibrary"
            @show-details="showPaperDetails"
          />

          <PdfViewer
            v-for="reader in workspacePdfReaders"
            :key="reader.documentId"
            class="persistent-pdf-reader"
            :class="{ 'pdf-reader-background': !fileViewVisible || reader.documentId !== workspacePdfDocumentId }"
            :inert="!fileViewVisible || reader.documentId !== workspacePdfDocumentId"
            :aria-hidden="!fileViewVisible || reader.documentId !== workspacePdfDocumentId"
            :active="fileViewVisible && reader.documentId === workspacePdfDocumentId"
            :source-url="reader.sourceUrl"
            :document-id="reader.documentId"
            :title="reader.title"
            :show-back-button="false"
          />

          <LatexPreviewSurface
            v-for="panel in latexPanels"
            :key="panel.key"
            :target="panel.key === activeLatexPanelKey ? latexPreviewSlot : null"
            :active="fileViewVisible && latexBuildVisible && panel.key === activeLatexPanelKey"
          >
            <LatexBuildPanel
              :ref="value => setLatexPanelInstance(panel.key, value)"
              :path="panel.entryPath"
              :name="panel.entryPath.split('/').pop() || ''"
              :project-id="panel.projectId"
              :active="fileViewVisible && latexBuildVisible && panel.key === activeLatexPanelKey"
              :auto-start="false"
              :resume-build-id="panel.buildId"
              :engine="panel.engine"
              :target-id="panel.targetId"
              :source-file="panel.key === activeLatexPanelKey ? latexSourceFile : undefined"
              :source-line="panel.key === activeLatexPanelKey ? latexSourceLine : undefined"
              :source-column="panel.key === activeLatexPanelKey ? latexSourceColumn : undefined"
              :pdf-max-auto-zoom="prefs.latexPdfMaxAutoZoom"
              @update:engine="value => { panel.engine = value; if (panel.key === activeLatexPanelKey) latexEngine = value }"
              @status="status => onLatexBuildStatus(panel, status)"
              @diagnostics="value => { panel.diagnostics = value }"
              @open-source="position => { if (panel.key === activeLatexPanelKey) openLatexSourcePosition(position) }"
            />
          </LatexPreviewSurface>

          <section v-if="hasPaper && !activeReaderTab" class="workspace-empty" role="status">
            <template v-if="readerLoadError?.paperId === activePaperId">
              <h2>{{ activePaperId.startsWith('preview-') ? '临时阅读已失效' : '无法打开论文' }}</h2>
              <p>{{ readerLoadError.message }}</p>
              <button class="primary-btn" @click="backToLibrary">返回文献库</button>
            </template>
            <p v-else>正在打开论文…</p>
          </section>

        <section v-show="!hasPaper && sidebarMode === 'library'" class="paper-library">
          <div class="library-header" :class="{ condensed: libraryScrolled }">
            <div class="library-header-titles">
              <h1>{{ currentCategoryLabel }}</h1>
              <p>{{ filteredPapers.length }} / {{ isSearchCategoryView ? searchCategoryPapers.length : paperStore.papers.length }} 篇文献</p>
            </div>
            <div class="header-actions">
              <div class="ranking-filters" aria-label="排名筛选">
                <select v-model="ccfFilter" class="ranking-filter" title="按 CCF 排名筛选">
                  <option value="all">全部 CCF</option>
                  <option value="CCF-A">CCF-A</option>
                  <option value="CCF-B">CCF-B</option>
                  <option value="CCF-C">CCF-C</option>
                  <option value="none">无 CCF</option>
                </select>
                <select v-model="sciFilter" class="ranking-filter" title="按 SCI 分区筛选">
                  <option value="all">全部 SCI</option>
                  <option value="Q1">Q1</option>
                  <option value="Q2">Q2</option>
                  <option value="Q3">Q3</option>
                  <option value="Q4">Q4</option>
                  <option value="none">无 SCI</option>
                </select>
              </div>
              <SortControl v-model="sortBy" :options="sortOptions" />
              <button class="primary-btn" @click="openUpload">上传 PDF</button>
              <button class="secondary-btn" @click="toggleSelectionMode">
                {{ selectionMode ? '取消选择' : '批量操作' }}
              </button>
            </div>
          </div>

          <!-- Batch operations toolbar -->
          <div v-if="selectionMode" class="batch-toolbar">
            <div class="batch-info">
              <label class="batch-checkbox">
                <input
                  type="checkbox"
                  :checked="isAllSelected"
                  @change="isAllSelected ? clearSelection() : selectAllPapers()"
                />
                <span>已选中 {{ selectedPaperIds.size }} 篇</span>
              </label>
            </div>
            <div class="batch-actions">
              <button
                v-if="!isSearchCategoryView"
                class="batch-btn"
                :disabled="selectedPaperIds.size === 0"
                @click="handleBatchMove"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
                移动到分类
              </button>
              <button
                v-if="!isSearchCategoryView"
                class="batch-btn"
                :disabled="selectedPaperIds.size === 0"
                @click="handleBatchSummarize"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 2L9 9 2 12l7 3 3 7 3-7 7-3-7-3z" />
                </svg>
                生成总结
              </button>
              <button
                class="batch-btn danger"
                :disabled="selectedPaperIds.size === 0"
                @click="handleBatchDelete"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6"/>
                  <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
                </svg>
                删除
              </button>
            </div>
          </div>

          <VirtualList :items="filteredPapers" class="paper-table" @scroll="onLibraryScroll">
            <template #default="{ item: paper }">
            <div
              role="button"
              tabindex="0"
              class="paper-row"
              :class="{ selected: selectedPaperIds.has(paper.id) }"
              @click="selectionMode ? togglePaperSelection(paper.id) : handlePaperRowActivate(paper)"
              @contextmenu="openPaperContextMenu($event, paper)"
              @keydown.enter.prevent="selectionMode ? togglePaperSelection(paper.id) : handlePaperRowActivate(paper)"
              @keydown.space.prevent="selectionMode ? togglePaperSelection(paper.id) : handlePaperRowActivate(paper)"
            >
              <div v-if="selectionMode" class="paper-checkbox">
                <input
                  type="checkbox"
                  :checked="selectedPaperIds.has(paper.id)"
                  @click.stop
                  @change="togglePaperSelection(paper.id)"
                />
              </div>
              <div class="paper-row-main">
                <h3>{{ paper.title }}</h3>
                <p class="paper-authors">{{ paper.authors.slice(0, 1).join(', ') || '未知作者' }}{{ paper.year ? ` · ${paper.year}` : '' }}</p>
                <div class="paper-meta">
                  <span v-if="paper.journal || paper.venue" class="paper-venue">{{ paper.journal || paper.venue }}</span>
                  <JournalRankingBadge :journal-name="paper.journal" :venue-name="paper.venue" :rankings="paper.rankings" />
                  <span v-if="paper.createdAt" class="paper-date">添加于 {{ new Date(paper.createdAt).toLocaleDateString() }}</span>
                  <span
                    v-if="!isSearchCategoryView && paperProcessingBadges.has(paper.id)"
                    class="badge paper-status-badge"
                    :class="`badge-${paperProcessingBadges.get(paper.id)!.tone}`"
                    :title="paperProcessingBadges.get(paper.id)!.title"
                  >{{ paperProcessingBadges.get(paper.id)!.label }}</span>
                </div>
                <div v-if="paper.tags?.length" class="paper-tags">
                  <span v-for="tag in paper.tags.slice(0, 3)" :key="tag" class="paper-tag">{{ tag }}</span>
                  <span v-if="paper.tags.length > 3" class="paper-tag more">+{{ paper.tags.length - 3 }}</span>
                </div>
                <div v-if="paper.abstract" class="paper-abstract-wrap">
                  <p class="paper-abstract" :class="{ expanded: isAbstractExpanded(paper.id) }">{{ cleanAbstract(paper.abstract) }}</p>
                  <button class="abstract-toggle" @click="toggleAbstract($event, paper.id)">{{ isAbstractExpanded(paper.id) ? '收起' : '展开' }}</button>
                </div>
              </div>
              <div class="paper-row-side">
                <span v-if="!selectedCategory && !isSearchCategoryView" class="category-pill">{{ paper.categoryId ? (categoryNameById.get(paper.categoryId) || '分类') : '未分类' }}</span>
                <span v-if="isSearchCategoryView && paper.savedAt" class="category-pill">收藏于 {{ new Date(paper.savedAt).toLocaleDateString() }}</span>
                <div class="paper-actions">
                  <template v-if="isSearchCategoryView">
                    <button class="paper-action-btn" @click.stop="showSearchPaperPopup(paper)" title="查看详细信息">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>
                    </button>
                    <button v-if="paper.url" class="paper-action-btn" @click="openPaperSource($event, paper.url)" title="前往原文">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                    </button>
                    <button class="paper-action-btn danger" @click="handleDeleteSearchPaper($event, paper.id)" title="从收藏中删除">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                    </button>
                  </template>
                  <template v-else>
                    <button class="paper-action-btn" @click.stop="paperCmiAiSummary(paper)" title="生成总结笔记">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L9 9 2 12l7 3 3 7 3-7 7-3-7-3z"/></svg>
                    </button>
                    <button class="paper-action-btn danger" @click="handleDeletePaper($event, paper.id)" title="删除">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                    </button>
                  </template>
                </div>
              </div>
            </div>

            </template>
            <template #footer>
            <div v-if="isSearchCategoryView && loadingSearchPapers" class="library-empty">正在加载搜索收藏…</div>
            <div v-else-if="!isSearchCategoryView && paperStore.loading" class="library-empty">正在加载文献…</div>
            <div v-else-if="!filteredPapers.length" class="library-empty">
              {{ query ? '没有匹配的文献' : (isSearchCategoryView ? '当前搜索收藏暂无论文' : '当前分类暂无文献') }}
            </div>
            </template>
          </VirtualList>
        </section>

        <section v-show="!hasPaper && sidebarMode === 'files' && !workspaceIsPdf" class="paper-library workspace-panel">
          <div v-if="filesError" class="workspace-error">{{ filesError }}</div>

          <div v-if="!selectedWorkspaceFile" class="workspace-empty">
            <div class="empty-icon">📁</div>
            <h2>选择一个文件开始查看或编辑</h2>
            <p>{{ isProjectWorkspace ? '左侧显示项目文件；编辑器、右键菜单和实时保存与文件页面一致。' : '左侧显示 data 工作区文件；papers/ 为受保护目录。' }}</p>
          </div>

          <section v-else class="workspace-editor-shell">
            <div v-if="selectedWorkspaceFile.type === 'directory'" class="workspace-empty compact">
              <div class="empty-icon">📂</div>
              <h2>{{ selectedWorkspaceFile.name }}</h2>
              <p>当前目录：{{ selectedWorkspaceFile.path || 'data/' }}</p>
            </div>

            <div v-else-if="selectedWorkspaceFile.editable" class="workspace-text-editor-wrap">
              <div v-if="workspaceIsOfflineCopy" class="workspace-offline-notice">
                当前显示的是{{ workspaceOfflineCachedAt ? ` ${workspaceOfflineCachedAt} 保存的` : '' }}本地副本；恢复连接后会自动刷新，离线期间仅可阅读。
              </div>
              <div v-if="mdSearchOpen && markdownPreviewVisible" class="md-find-bar">
                <div class="md-find-field">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                  <input
                    ref="mdSearchInput"
                    v-model="mdSearchQuery"
                    type="text"
                    placeholder="在预览中查找"
                    aria-label="在 Markdown 预览中查找"
                    @keydown.enter.prevent="stepMarkdownSearch(($event as KeyboardEvent).shiftKey ? -1 : 1)"
                    @keydown.esc.prevent="closeMarkdownSearch"
                  />
                  <span class="md-find-count" :class="{ 'has-results': mdSearchTotal }">{{ mdSearchTotal ? `${mdSearchIndex + 1}/${mdSearchTotal}` : (mdSearchQuery ? '无结果' : '') }}</span>
                </div>
                <button class="md-find-btn" title="上一个 (Shift+Enter)" :disabled="!mdSearchTotal" @click="stepMarkdownSearch(-1)">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15" /></svg>
                </button>
                <button class="md-find-btn" title="下一个 (Enter)" :disabled="!mdSearchTotal" @click="stepMarkdownSearch(1)">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
                </button>
                <button class="md-find-btn close" title="关闭 (Esc)" @click="closeMarkdownSearch">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
              </div>
              <div v-if="currentLiveClient?.conflict.value" class="workspace-live-conflict">
                {{ currentLiveClient.error.value || '文件存在外部修改或未同步草稿。' }}
                <button @click="resolveCurrentLiveConflict('use-live')">保留编辑器版本</button>
                <button @click="resolveCurrentLiveConflict('use-disk')">使用服务端版本</button>
              </div>
              <div
                ref="markdownSplitLayoutRef"
                :class="[
                  'workspace-editor-content',
                  {
                    'workspace-editor-content-split': markdownIsSplit,
                    'workspace-editor-content-editor-right': markdownIsSplit && !markdownSplitEditorOnLeft,
                    'workspace-latex-split': workspaceIsLatex && latexBuildVisible,
                    'latex-split-auto': workspaceIsLatex && latexBuildVisible && latexSplitRatio === null,
                    'latex-split-editor-right': workspaceIsLatex && latexBuildVisible && !latexSplitEditorFirst,
                  },
                ]"
                :style="markdownIsSplit
                  ? markdownSplitLayoutStyle
                  : workspaceIsLatex && latexBuildVisible
                    ? latexSplitLayoutStyle
                    : undefined"
              >
                <div v-show="markdownPreviewVisible" class="workspace-md-preview-shell">
                  <div class="workspace-md-preview-column">
                    <div ref="markdownPreviewRef" class="workspace-md-preview" @scroll="updateMarkdownPreviewScroll">
                      <div v-if="markdownPreviewPending" class="workspace-md-preview-loading">正在同步文件内容…</div>
                      <MarkdownContent
                        v-else-if="markdownPreviewVisible"
                        :style="{ fontSize: `${theme.editor.markdownFontSize}px` }"
                        :content="markdownPreviewContent"
                        :source-map="true"
                        :incremental="true"
                      />
                    </div>
                    <footer class="workspace-status-bar">
                      <span>{{ workspaceDocStats.words }} 词</span>
                      <span>{{ workspaceDocStats.chars }} 字符</span>
                      <span>{{ workspaceDocStats.lines }} 行</span>
                      <span class="status-spacer" />
                      <span>{{ markdownPreviewHeadings.length }} 个标题</span>
                      <span v-if="markdownViewMode === 'preview' && workspaceFileInfo">{{ workspaceFileInfo }}</span>
                      <span class="status-hint">Ctrl+F 查找</span>
                    </footer>
                  </div>
                <aside class="markdown-preview-strip" aria-label="Markdown 文档预览条">
                  <div
                    class="markdown-preview-rail"
                    role="slider"
                    tabindex="0"
                    aria-label="拖动以快速浏览 Markdown 文档"
                    aria-valuemin="0"
                    aria-valuemax="100"
                    :aria-valuenow="Math.round(markdownScrollPercent)"
                    @pointerdown="onMarkdownPreviewRailPointerDown"
                    @pointermove="onMarkdownPreviewRailPointerMove"
                    @keydown.up.prevent="scrollMarkdownPreviewRailTo(markdownScrollPercent - 5)"
                    @keydown.down.prevent="scrollMarkdownPreviewRailTo(markdownScrollPercent + 5)"
                    @keydown.home.prevent="scrollMarkdownPreviewRailTo(0)"
                    @keydown.end.prevent="scrollMarkdownPreviewRailTo(100)"
                  >
                    <span
                      class="markdown-preview-viewport"
                      :style="{ top: `${markdownScrollPercent}%`, height: `${markdownViewportPercent}%`, transform: `translateY(-${markdownScrollPercent}%)` }"
                    />
                    <button
                      v-for="heading in markdownPreviewHeadings"
                      :key="`${heading.percent}-${heading.title}`"
                      type="button"
                      class="markdown-preview-heading"
                      :class="`level-${heading.level}`"
                      :style="{ top: `${heading.percent}%`, transform: `translateY(-${heading.percent}%)` }"
                      :title="heading.title"
                      :aria-label="`跳转到标题：${heading.title}`"
                      @pointerdown.stop
                      @click.stop="scrollMarkdownPreviewToLine(heading.line)"
                    />
                  </div>
                </aside>
              </div>
              <div
                v-if="markdownIsSplit"
                ref="markdownSplitDividerRef"
                class="markdown-split-divider"
                :class="{ active: markdownSplitResizeActive }"
                role="separator"
                tabindex="0"
                :aria-orientation="markdownSplitIsVertical() ? 'horizontal' : 'vertical'"
                aria-label="调整编辑区和预览区宽度"
                aria-valuemin="20"
                aria-valuemax="80"
                :aria-valuenow="Math.round(markdownSplitRatio)"
                @pointerdown="startMarkdownSplitResize"
                @pointermove="onMarkdownSplitResize"
                @pointerup="endMarkdownSplitResize"
                @pointercancel="endMarkdownSplitResize"
                @keydown.left.prevent="adjustMarkdownSplitRatio(-5)"
                @keydown.right.prevent="adjustMarkdownSplitRatio(5)"
              >
                <span class="markdown-split-divider-grip" aria-hidden="true" />
              </div>
              <HtmlPreview
                v-if="htmlPreviewVisible"
                :key="`html-preview:${fileTabKey({ projectId: currentWorkspaceProjectId, path: selectedWorkspacePath })}`"
                :content="workspaceContent"
                :name="selectedWorkspaceFile.name"
                :path="selectedWorkspacePath"
                :project-id="currentWorkspaceProjectId"
              />
              <CodeEditor
                ref="workspaceEditorRef"
                v-show="markdownEditorVisible && !htmlPreviewVisible && !(workspaceIsLatex && latexBuildVisible && latexPdfOnly)"
                :model-value="workspaceEditorValue"
                :doc-key="workspaceEditorDocKey"
                :suspended="workspaceContentLoading"
                :language="workspaceLanguage"
                :markdown-live="workspaceIsMarkdown && markdownViewMode === 'live'"
                :readonly="!workspaceCanEdit"
                :font-size="workspaceEditorFontSize"
                :max-line-width="workspaceEditorMaxLineWidth"
                :tab-size="theme.editor.tabSize"
                :line-wrap="theme.editor.lineWrap"
                :line-numbers="theme.editor.lineNumbers"
                :collab-y-text="currentLiveClient?.ytext || null"
                class="workspace-code-editor"
                @update:model-value="workspaceContent = $event"
                :diagnostics="workspaceEditorDiagnostics"
                :latex-symbols="workspaceLatexSymbols"
                @save="saveWorkspaceFile"
                @run="recompileLatexFromShortcut"
                @scroll="onMarkdownEditorScroll"
                @cursor="onWorkspaceEditorCursor"
              >
                <template #statusbar="{ line, column, selected, selectedWords, cursors, openGotoLine, openSymbols }">
                  <footer class="workspace-status-bar">
                    <span class="status-save" :class="`tone-${workspaceSaveState.tone}`" :title="workspaceSaveState.title">
                      <span class="status-save-dot" aria-hidden="true" />{{ workspaceSaveState.label }}
                    </span>
                    <span>{{ workspaceDocStats.words }} 词</span>
                    <span>{{ workspaceDocStats.chars }} 字符</span>
                    <span class="status-spacer" />
                    <button
                      v-if="workspaceIsProse"
                      type="button"
                      class="status-outline"
                      :title="workspaceIsMarkdown ? '跳转到标题 (Ctrl+Shift+O)' : '跳转到章节、图表或标签 (Ctrl+Shift+O)'"
                      @click="openSymbols()"
                    ><ToolIcon name="outline" :size="13" /><span>大纲</span><kbd>Ctrl+Shift+O</kbd></button>
                    <span v-if="cursors > 1" class="status-selection">{{ cursors }} 个光标</span>
                    <span v-if="selected" class="status-selection">已选 {{ selectedWords }} 词 · {{ selected }} 字符</span>
                    <button type="button" class="status-item" title="跳转到行 (Ctrl+G)" @click="openGotoLine()">行 {{ line }}，列 {{ column }}</button>
                    <span class="status-muted">共 {{ workspaceDocStats.lines }} 行</span>
                    <span class="status-muted" title="缩进宽度（可在设置中修改）">空格: {{ theme.editor.tabSize }}</span>
                    <span v-if="workspaceFileInfo" class="status-muted">{{ workspaceFileInfo }}</span>
                  </footer>
                </template>
              </CodeEditor>
              <div
                v-if="workspaceIsLatex && latexBuildVisible && !latexPdfOnly"
                ref="latexSplitDividerRef"
                class="latex-split-divider"
                :class="{ active: latexSplitResizeActive }"
                role="separator"
                tabindex="0"
                :aria-orientation="markdownSplitIsVertical() ? 'horizontal' : 'vertical'"
                aria-label="调整 LaTeX 编辑器和 PDF 预览大小"
                :title="latexSplitRatio === null ? '拖动调整宽度（当前按行宽自动分配）' : '拖动调整宽度，双击恢复按行宽自动分配'"
                aria-valuemin="20"
                aria-valuemax="80"
                :aria-valuenow="latexSplitRatio === null ? undefined : Math.round(latexSplitRatio)"
                @dblclick="animateLayout(resetLatexSplitRatio)"
                @pointerdown="startLatexSplitResize"
                @pointermove="onLatexSplitResize"
                @pointerup="endLatexSplitResize"
                @pointercancel="endLatexSplitResize"
                @keydown.left.prevent="adjustLatexSplitRatio(-5)"
                @keydown.right.prevent="adjustLatexSplitRatio(5)"
                @keydown.up.prevent="adjustLatexSplitRatio(-5)"
                @keydown.down.prevent="adjustLatexSplitRatio(5)"
              >
                <span class="latex-split-divider-grip" aria-hidden="true" />
              </div>
              <div
                v-if="workspaceIsLatex && latexEntryPath && latexBuildVisible"
                ref="latexPreviewSlot"
                class="workspace-latex-preview-pane"
                aria-hidden="true"
              />
                </div>
              </div>

            <div v-else-if="workspaceIsImage" class="workspace-preview-panel">
              <img :src="api.getFileImageUrl(selectedWorkspaceFile?.path || '', workspaceImageVersion)" :alt="selectedWorkspaceFile?.name || ''" />
            </div>

            <div v-else-if="workspaceIsOffice" class="workspace-office-preview-wrap">
              <OfficePreview :path="selectedWorkspaceFile?.path || ''" :name="selectedWorkspaceFile?.name || ''" />
            </div>

            <div v-else-if="workspaceIsLegacyOffice" class="workspace-empty compact">
              <div class="empty-icon">📝</div>
              <h2>暂不支持预览旧版 Office 格式</h2>
              <p>.doc / .xls / .ppt 是旧版二进制 Office 格式，当前 officecli 预览仅支持 .docx / .xlsx / .pptx。请先转换为新版格式后再预览。</p>
              <button v-if="selectedWorkspaceFile?.type === 'file'" class="primary-btn" @click="selectedWorkspaceFile && downloadWorkspaceFile(selectedWorkspaceFile)">下载文件</button>
            </div>

            <div v-else class="workspace-empty compact">
              <div class="empty-icon">📄</div>
              <h2>此文件不能直接编辑</h2>
              <p>支持直接编辑常见文本文件。其他不支持预览的二进制文件和超过大小限制的文件请下载后处理。</p>
              <button v-if="selectedWorkspaceFile?.type === 'file'" class="primary-btn" @click="selectedWorkspaceFile && downloadWorkspaceFile(selectedWorkspaceFile)">下载文件</button>
            </div>
          </section>
        </section>

        <Teleport to="body">
          <Transition name="history-compare">
            <div
              v-if="projectHistoryCompareLoading || projectHistoryCompare || projectHistoryCompareError"
              class="project-history-compare-layer"
              @click.self="closeProjectHistoryCompare"
            >
              <section class="project-history-compare-dialog" role="dialog" aria-modal="true" aria-label="历史版本对比">
                <header class="project-history-compare-header">
                  <div>
                    <span class="project-history-compare-kicker">版本历史</span>
                    <h2>{{ projectHistoryCompare?.title || '加载历史差异' }}</h2>
                    <p v-if="projectHistoryCompare">历史版本 → 当前版本 · {{ projectHistoryCompare.files.length }} 个文件</p>
                  </div>
                  <button type="button" class="project-history-compare-close" aria-label="关闭对比窗口" @click="closeProjectHistoryCompare">×</button>
                </header>

                <div v-if="projectHistoryCompareLoading" class="project-history-compare-loading">正在加载历史版本和当前版本…</div>
                <div v-else-if="projectHistoryCompareError" class="project-history-compare-error">{{ projectHistoryCompareError }}</div>
                <div v-else-if="projectHistoryCompare" class="project-history-compare-body">
                  <div class="project-history-compare-summary">
                    <span>本次检查点包含 {{ projectHistoryCompare.files.length }} 个文件</span>
                    <div class="project-history-compare-file-list">
                      <span v-for="file in projectHistoryCompare.files" :key="file.path" :title="file.path">{{ file.path }}</span>
                    </div>
                  </div>

                  <div class="project-history-compare-files">
                    <article
                      v-for="file in projectHistoryCompare.files"
                      :key="file.revisionId"
                      class="project-history-compare-file"
                      :class="{ collapsed: !projectHistoryCompareFileExpanded(file), unchanged: !projectHistoryCompareFileChanged(file) }"
                    >
                      <header class="project-history-compare-file-header">
                        <div>
                          <strong :title="file.path">{{ file.path }}</strong>
                          <span>{{ file.sourceLabel }} → 当前版本 · {{ projectHistoryCompareFileChanged(file) ? '有变更' : '无变更' }}</span>
                        </div>
                        <div class="project-history-compare-file-actions">
                          <span v-if="file.currentContent === null" class="project-history-compare-file-status">文件已删除</span>
                          <button type="button" class="project-history-compare-file-toggle" @click="toggleProjectHistoryCompareFile(file.revisionId)">
                            {{ projectHistoryCompareFileExpanded(file) ? '收起' : '展开' }}
                          </button>
                        </div>
                      </header>
                      <HistoryCompareEditor
                        v-if="projectHistoryCompareFileExpanded(file)"
                        class="project-history-compare-file-editor"
                        :before="file.sourceContent || ''"
                        :after="file.currentContent || ''"
                        :before-label="file.sourceLabel"
                        after-label="当前版本"
                        :language="projectHistoryCompareLanguage(file.path)"
                      />
                    </article>
                  </div>
                </div>
              </section>
            </div>
          </Transition>
        </Teleport>

        <section v-show="!hasPaper && sidebarMode === 'ieee'" class="paper-library workspace-panel ieee-workspace-panel">
          <IeeeJournalBrowser
            v-if="ieeeVisited"
            :journals="ieeeJournalPreferences.journals"
            :selected-journal-id="selectedIeeeJournalId"
            :default-ranking-keywords="ieeeJournalPreferences.defaultRankingKeywords"
            @select-journal="openIeeeJournal"
            @importPdf="handleSearchImportPdf"
            @save="handleSearchSave"
            @readPdf="openTemporaryPdf"
          />
        </section>

        <section v-show="!hasPaper && sidebarMode === 'settings'" class="paper-library workspace-panel settings-workspace-panel">
          <div class="library-header">
            <div>
              <h1>设置</h1>
              <p>{{ settingsSections.find(section => section.id === settingsSection)?.label }}</p>
            </div>
          </div>
          <SettingsContent v-if="settingsVisited" :active-tab="settingsSection" />
        </section>
          </div>
        </div>
      </main>

      <div
        v-if="!isMobile && chatOpen && chatForm !== 'floating'"
        class="resizer side-resizer"
        :class="{ active: resizing === 'right', 'chat-left-resizer': chatForm === 'left' }"
        @mousedown="startResize('right', $event)"
      />

      <div v-if="isMobile && mobileChat" class="mobile-overlay" @click="mobileChat = false" />

      <aside
        v-show="isMobile ? mobileChat : true"
        class="app-chat"
        :class="{
          'mobile-drawer': isMobile,
          'bg-active': !!theme.backgroundImage,
          closed: !isMobile && !chatOpen,
          floating: !isMobile && chatForm === 'floating',
          'below-tabs': !isMobile && chatForm === 'floating' && (workbenchTabsVisible || headerMerged),
          'dock-left': !isMobile && chatForm === 'left',
        }"
        :style="!isMobile ? { width: chatPanelWidth + 'px', minWidth: chatPanelWidth + 'px', '--chat-content-width': chatWidth + 'px' } : {}"
        :inert="isMobile ? !mobileChat : !chatOpen"
        :aria-hidden="isMobile ? !mobileChat : !chatOpen"
      >
        <div class="app-chat-content">
        <div
          v-if="!isMobile && chatForm === 'floating'"
          class="chat-float-resizer"
          aria-hidden="true"
          @mousedown="startResize('right', $event)"
        />
        <ChatPanel
          :visible-resource="visibleChatResource"
          :current-resource-notice="currentChatResourceNotice"
          :resolve-file-reference="resolveWorkspaceFileReference"
          :show-current-resource-notice="!isProjectMode"
          @close="isMobile ? (mobileChat = false) : closeChatPanel()"
          @open-file="openWorkspaceFileReference"
        >
          <template v-if="!isMobile" #header-actions>
            <div class="chat-form-menu" @keydown.escape.stop="chatFormMenuOpen = false">
              <button
                type="button"
                class="tb-btn chat-form-trigger"
                :class="{ active: chatFormMenuOpen }"
                :title="`对话位置：${chatFormOptions.find(option => option.form === chatForm)?.label || ''}`"
                aria-label="对话位置"
                aria-haspopup="menu"
                :aria-expanded="chatFormMenuOpen"
                @click.stop="chatFormMenuOpen = !chatFormMenuOpen"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <path v-if="chatForm === 'floating'" d="M13 8h5v8h-5z" />
                  <path v-else-if="chatForm === 'left'" d="M9 3v18" />
                  <path v-else d="M15 3v18" />
                </svg>
              </button>
              <Transition name="popover">
              <div v-if="chatFormMenuOpen" class="chat-form-popover" role="menu" @click.stop>
                <div class="chat-form-popover-title">{{ chatContextLabel }}时的对话位置</div>
                <button
                  v-for="option in chatFormOptions"
                  :key="option.form"
                  type="button"
                  role="menuitemradio"
                  class="chat-form-option"
                  :class="{ active: option.form === chatForm }"
                  :aria-checked="option.form === chatForm"
                  :title="option.title"
                  @click="setChatForm(option.form); chatFormMenuOpen = false"
                >
                  <span>{{ option.label }}</span>
                  <small>{{ option.title }}</small>
                </button>
              </div>
              </Transition>
            </div>
          </template>
        </ChatPanel>
        </div>
      </aside>
    </div>

    <QuickOpen
      v-model:mode="quickOpenMode"
      :open="quickOpenVisible"
      :recent="quickOpenRecent"
      :files="quickOpenFiles"
      :loading="quickOpenLoading"
      :scope-label="quickOpenScopeLabel"
      :papers-enabled="headerMerged"
      @close="closeQuickOpen"
      @select="selectQuickOpenItem"
      @paper-query="onQuickOpenPaperQuery"
    >
      <template v-if="headerMerged" #papers>
        <TopSearchBar
          ref="topSearchRef"
          embedded
          :status-target="taskStatusSlot"
          @select="onPaperSearchSelect"
          @save="onPaperSearchSave"
          @import-pdf="onPaperSearchImport"
          @read-pdf="onPaperSearchRead"
          @dismiss="closeQuickOpen"
          @back="quickOpenMode = 'files'"
          @reveal="openQuickOpen('papers')"
        />
      </template>
    </QuickOpen>
    <UploadDialog v-if="showUpload" :categoryId="uploadCategoryId" @close="showUpload = false; refreshLibrary()" />
    <Modal v-model="showIeeeJournalDialog" title="添加 IEEE 期刊" maxWidth="560px" @close="newIeeeJournal = { displayName: '', publicationTitle: '', publicationNumber: '' }">
      <div class="ieee-journal-dialog">
        <p>填写 IEEE Xplore 期刊信息。publicationNumber 是期刊固定的 <code>punumber</code>，不是动态的 <code>isnumber</code>。</p>
        <label>显示名<input v-model="newIeeeJournal.displayName" placeholder="例如：TMC" maxlength="120" /></label>
        <label>IEEE 期刊全称<input v-model="newIeeeJournal.publicationTitle" placeholder="例如：IEEE Transactions on Mobile Computing" maxlength="500" /></label>
        <label>publicationNumber<input v-model="newIeeeJournal.publicationNumber" inputmode="numeric" pattern="[0-9]*" placeholder="例如：7755" maxlength="20" @input="newIeeeJournal.publicationNumber = newIeeeJournal.publicationNumber.replace(/\D/g, '')" /></label>
        <p v-if="ieeeJournalError" class="error-text">{{ ieeeJournalError }}</p>
      </div>
      <template #footer>
        <button class="btn btn-ghost" @click="showIeeeJournalDialog = false">取消</button>
        <button class="btn btn-primary" :disabled="savingIeeeJournal" @click="addIeeeJournal">{{ savingIeeeJournal ? '添加中…' : '添加期刊' }}</button>
      </template>
    </Modal>
    <Modal v-model="showEditIeeeJournalDialog" title="编辑 IEEE 期刊" maxWidth="560px" @close="editingIeeeJournalId = ''">
      <div class="ieee-journal-dialog">
        <p>修改显示名、IEEE 期刊全称或固定的 <code>publicationNumber</code>。</p>
        <label>显示名<input v-model="editingIeeeJournal.displayName" maxlength="120" /></label>
        <label>IEEE 期刊全称<input v-model="editingIeeeJournal.publicationTitle" maxlength="500" /></label>
        <label>publicationNumber<input v-model="editingIeeeJournal.publicationNumber" inputmode="numeric" pattern="[0-9]*" maxlength="20" @input="editingIeeeJournal.publicationNumber = editingIeeeJournal.publicationNumber.replace(/\D/g, '')" /></label>
        <p v-if="ieeeJournalError" class="error-text">{{ ieeeJournalError }}</p>
      </div>
      <template #footer>
        <button class="btn btn-ghost" @click="showEditIeeeJournalDialog = false">取消</button>
        <button class="btn btn-primary" :disabled="savingIeeeJournal" @click="saveIeeeJournalEdit">{{ savingIeeeJournal ? '保存中…' : '保存修改' }}</button>
      </template>
    </Modal>
    <SaveToCategoryDialog
      v-if="showSaveToCategory"
      v-model="showSaveToCategory"
      :papers="papersToSave"
      @saved="handlePapersSaved"
    />
    <ImportToLibraryDialog
      v-if="importDialogVisited"
      v-model="showImportToLibrary"
      :papers="papersToImport"
      @started="handleImportStarted"
    />

    <Modal v-model="showReparseDialog" title="选择重新解析操作" maxWidth="680px">
      <div class="reparse-dialog">
        <p class="reparse-dialog-hint">可组合执行多项操作；不选择 MinerU 时，其余操作只能使用已完成的 MinerU 结果。</p>
        <div v-if="reparseInfoLoading" class="reparse-loading">正在加载论文状态…</div>
        <template v-else-if="reparseInfo">
          <section class="reparse-paper-summary">
            <h4>{{ reparseInfo.title }}</h4>
            <p>{{ reparseInfo.authors.join(', ') || '未知作者' }}<template v-if="reparseInfo.year"> · {{ reparseInfo.year }}</template></p>
            <p v-if="reparseInfo.doi">DOI: {{ reparseInfo.doi }}</p>
            <p v-if="reparseInfo.journal || reparseInfo.venue">{{ reparseInfo.journal || reparseInfo.venue }}</p>
          </section>

          <section class="reparse-status-grid" aria-label="当前论文状态">
            <div><span>MinerU</span><strong :class="{ ready: reparseInfo.mineruAvailable }">{{ reparseInfo.mineruAvailable ? '可用' : '不可用' }}</strong></div>
            <div><span>解析状态</span><strong>{{ statusMap[reparseInfo.parseStatus] || reparseInfo.parseStatus }}</strong></div>
            <div><span>向量状态</span><strong>{{ statusMap[reparseInfo.embeddingStatus] || reparseInfo.embeddingStatus }}</strong></div>
            <div><span>现有摘要</span><strong>{{ reparseInfo.abstractLength ? `${reparseInfo.abstractLength.toLocaleString()} 字符` : '无' }}</strong></div>
            <div><span>上次解析</span><strong>{{ reparseInfo.parsedAt ? new Date(reparseInfo.parsedAt).toLocaleString() : '—' }}</strong></div>
            <div><span>上次向量化</span><strong>{{ reparseInfo.embeddedAt ? new Date(reparseInfo.embeddedAt).toLocaleString() : '—' }}</strong></div>
          </section>

          <div class="reparse-selection-toolbar" aria-label="批量选择操作">
            <button type="button" @click="selectAllReparseActions">全选</button>
            <button type="button" @click="invertReparseActions">反选</button>
            <button type="button" @click="clearReparseActions">清空</button>
            <span>已选 {{ selectedReparseActionList.length }} 项</span>
          </div>

          <div class="reparse-action-list">
            <label
              v-for="option in reparseActionOptions"
              :key="option.value"
              class="reparse-action-option"
              :class="{ disabled: isReparseActionDisabled(option.value), selected: selectedReparseActions.has(option.value) }"
            >
              <input
                type="checkbox"
                :checked="selectedReparseActions.has(option.value)"
                :disabled="isReparseActionDisabled(option.value)"
                @change="toggleReparseAction(option.value, ($event.target as HTMLInputElement).checked)"
              />
              <span>
                <strong>{{ option.label }}</strong>
                <small>{{ option.description }}</small>
              </span>
            </label>
          </div>
          <p v-if="!reparseInfo.mineruAvailable && !selectedReparseActions.has('mineru')" class="reparse-dependency-hint">请先选择“重新 MinerU 解析”，才能执行向量化、元数据或摘要操作。</p>
        </template>
        <p v-if="reparseError" class="reparse-error">{{ reparseError }}</p>
      </div>
      <template #footer>
        <button class="btn btn-ghost" :disabled="reparseSubmitting" @click="showReparseDialog = false">取消</button>
        <button class="btn btn-primary" :disabled="!reparseInfo || !selectedReparseActionList.length || reparseSubmitting" @click="submitReparseActions">
          {{ reparseSubmitting ? '创建任务中…' : `执行 ${selectedReparseActionList.length} 项操作` }}
        </button>
      </template>
    </Modal>
    
    <!-- Search Paper Detail Popup -->
    <Modal
      v-model="showSearchPaperDetail"
      title="论文详情"
      maxWidth="600px"
    >
      <template v-if="selectedSearchPaper">
        <div class="paper-detail-content">
          <h4 class="detail-title">{{ selectedSearchPaper.title }}</h4>
          
          <div class="detail-grid">
            <div class="detail-row">
              <span class="detail-label">作者</span>
              <span>{{ selectedSearchPaper.authors?.join(', ') || '未知' }}</span>
            </div>
            <div v-if="selectedSearchPaper.year" class="detail-row">
              <span class="detail-label">年份</span>
              <span>{{ selectedSearchPaper.year }}</span>
            </div>
            <div v-if="selectedSearchPaper.journal || selectedSearchPaper.venue" class="detail-row">
              <span class="detail-label">期刊/会议</span>
              <span>{{ selectedSearchPaper.journal || selectedSearchPaper.venue }}</span>
            </div>
            <div v-if="selectedSearchPaper.doi" class="detail-row">
              <span class="detail-label">DOI</span>
              <span>{{ selectedSearchPaper.doi }}</span>
            </div>
            <div class="detail-row">
              <span class="detail-label">来源</span>
              <span>{{ selectedSearchPaper.source }}</span>
            </div>
          </div>
          
          <div v-if="selectedSearchPaper.abstract" class="detail-abstract">
            <span class="detail-label">摘要</span>
            <p>{{ selectedSearchPaper.abstract }}</p>
          </div>
        </div>
      </template>
      
      <template #footer>
        <button class="btn btn-ghost" @click="showSearchPaperDetail = false">关闭</button>
        <a v-if="selectedSearchPaper?.url" :href="selectedSearchPaper.url" target="_blank" class="btn btn-primary">
          查看原文
        </a>
      </template>
    </Modal>

    <!-- Paper Details Modal -->
    <Modal
      v-model="showPaperDetailsModal"
      title="论文详情"
      maxWidth="600px"
    >
      <template v-if="paperDetails">
        <div class="paper-detail-content">
          <h4 class="detail-title">{{ paperDetails.title }}</h4>
          
          <div class="detail-grid">
            <div class="detail-row">
              <span class="detail-label">作者</span>
              <span>{{ paperDetails.authors?.join(', ') || '未知' }}</span>
            </div>
            <div v-if="paperDetails.year" class="detail-row">
              <span class="detail-label">年份</span>
              <span>{{ paperDetails.year }}</span>
            </div>
            <div v-if="paperDetails.doi" class="detail-row">
              <span class="detail-label">DOI</span>
              <span>{{ paperDetails.doi }}</span>
            </div>
            <div v-if="paperDetails.journal" class="detail-row">
              <span class="detail-label">期刊</span>
              <span>{{ paperDetails.journal }}</span>
            </div>
            <div v-if="paperDetails.venue" class="detail-row">
              <span class="detail-label">会议</span>
              <span>{{ paperDetails.venue }}</span>
            </div>
            <div class="detail-row">
              <span class="detail-label">分类</span>
              <span>{{ paperDetails.categoryId ? (categoryNameById.get(paperDetails.categoryId) || '—') : '未分类' }}</span>
            </div>
            <div class="detail-row">
              <span class="detail-label">解析状态</span>
              <span>{{ statusMap[paperDetails.parseStatus] || paperDetails.parseStatus }}</span>
            </div>
            <div v-if="paperDetails.parseStatus === 'failed' && lastParseError(paperDetails)" class="detail-row">
              <span class="detail-label">失败原因</span>
              <span>{{ lastParseError(paperDetails) }}</span>
            </div>
            <div v-if="paperDetails.createdAt" class="detail-row">
              <span class="detail-label">上传时间</span>
              <span>{{ new Date(paperDetails.createdAt).toLocaleString() }}</span>
            </div>
          </div>
          
          <div v-if="paperDetails.abstract" class="detail-abstract">
            <span class="detail-label">摘要</span>
            <p>{{ paperDetails.abstract }}</p>
          </div>
        </div>
      </template>
    </Modal>

    <!-- Batch Move Dialog -->
    <Modal v-model="showMoveDialog" title="移动到分类">
      <template #default>
        <div class="move-dialog-content">
          <p class="move-dialog-hint">将选中的 {{ selectedPaperIds.size }} 篇文献移动到：</p>
          <Select
            v-model="moveTargetCategory"
            :options="[
              { value: 'uncategorized', label: '未分类' },
              ...flattenedCategories.map(cat => ({ value: cat.value, label: cat.label }))
            ]"
            placeholder="请选择分类"
          />
        </div>
      </template>
      <template #footer>
        <button class="btn btn-ghost" @click="showMoveDialog = false">取消</button>
        <button
          class="btn btn-primary"
          :disabled="!moveTargetCategory"
          @click="confirmBatchMove"
        >
          移动
        </button>
      </template>
    </Modal>
  </div>
</template>

<style scoped>
.app-layout {
  display: flex;
  flex-direction: column;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
}

/* ── Header ──────────────────────────────────────────────────────────────── */

.app-header {
  height: var(--header-height);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, clamp(360px, 56vw, 960px)) minmax(0, 1fr);
  column-gap: 8px;
  align-items: center;
  padding: 0 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-card);
  flex-shrink: 0;
  z-index: 20;
  position: relative;
}

.header-left {
  display: flex;
  align-items: center;
  gap: 2px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow: visible;
  justify-self: stretch;
  position: relative;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  justify-self: end;
}

.header-center {
  display: flex;
  justify-content: center;
  align-items: center;
  width: 100%;
  min-width: 0;
  justify-self: stretch;
}

.brand {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.04em;
  color: var(--color-primary);
  margin-left: 6px;
  flex-shrink: 0;
}

.header-paper-title {
  margin-left: 12px;
  font-size: 13px;
  color: var(--color-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.icon-btn {
  width: 32px;
  height: 32px;
  flex: 0 0 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--color-text-muted);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background var(--transition), color var(--transition), transform var(--transition);
}

.icon-btn:hover {
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
}
.icon-btn:active { transform: scale(0.92); }

.ieee-journal-dialog { display: grid; gap: 14px; }
.ieee-journal-dialog p { margin: 0; color: var(--color-text-secondary); font-size: 13px; line-height: 1.55; }
.ieee-journal-dialog label { display: grid; gap: 6px; color: var(--color-text); font-size: 13px; font-weight: 600; }
.ieee-journal-dialog input { width: 100%; box-sizing: border-box; padding: 9px 10px; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-bg); color: var(--color-text); font: inherit; font-weight: 400; }
.ieee-journal-dialog input:focus { outline: none; border-color: var(--color-primary); }

.icon-btn.active {
  color: var(--color-primary);
  background: var(--color-primary-soft);
}

.chat-toggle.active {
  color: var(--color-primary);
  background: var(--color-primary-soft);
}

/* ── Body ─────────────────────────────────────────────────────────────────── */

.app-body {
  flex: 1;
  display: flex;
  overflow: hidden;
  position: relative;
}

.app-sidebar {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-bg-card);
  border-right: 1px solid var(--color-border);
  flex-shrink: 0;
  transform: translateX(0);
  /* Width changes once, not on every animation frame. */
  transition: transform 180ms ease, visibility 0s;
  position: relative;
  z-index: 1;
}
/* Leave the flow at once (the workbench widens in a single reflow) but keep
   the panel's width so it visibly slides out over it, like the chat panel.
   Previously the width dropped to 0 first and the slide was clipped away. */
.app-body.has-rail { --app-rail-width: 48px; }
.app-sidebar.closed {
  position: absolute;
  inset-block: 0;
  /* Slide out from behind the rail (which sits above it). */
  left: var(--app-rail-width, 0px);
  pointer-events: none;
  transform: translateX(-100%);
  visibility: hidden;
  transition: transform 180ms ease, visibility 0s 180ms;
}

.sidebar-panel-enter-active,
.sidebar-panel-leave-active {
  transition: opacity 190ms ease, transform 190ms cubic-bezier(0.4, 0, 0.2, 1);
}
.sidebar-panel-enter-from { opacity: 0; transform: translate3d(10px, 0, 0); }
.sidebar-panel-leave-to { opacity: 0; transform: translate3d(-8px, 0, 0); }
.sidebar-panel-leave-active {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

.app-main {
  flex: 1;
  overflow: hidden;
  min-width: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
/* The view below the tab strip; leaving views are positioned against it. */
.app-main-view {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  position: relative;
}

/* ── Editor actions at the right end of the tab strip ─────────────────────── */
.tab-tool-btn {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: background var(--transition), color var(--transition);
}
.tab-tool-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-text) 9%, transparent);
  color: var(--color-text);
}
.tab-tool-btn.active { background: var(--color-primary-soft); color: var(--color-primary); }
.tab-tool-btn.labeled {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: auto;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
}
.tab-tool-btn.labeled.active { border-color: rgba(var(--color-primary-rgb), 0.35); background: var(--color-primary-soft); }
.tab-tool-btn.labeled.primary { border-color: var(--color-primary); background: var(--color-primary); color: #fff; }
.tab-tool-btn.labeled.primary:hover:not(:disabled) { background: var(--color-primary-hover); color: #fff; }
.tab-tool-btn.danger { color: var(--color-error); }
.tab-tool-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.tab-tool-menu { position: relative; display: flex; }
/* Merged top bar: task progress and the chat toggle at the strip's right end. */
.strip-task-status { display: flex; align-items: center; }
.strip-task-status:empty { display: none; }
.strip-chat-toggle { width: 30px; }
.tab-tool-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 232px;
  padding: 5px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-card);
  box-shadow: var(--shadow-lg);
}
.tab-tool-option {
  width: 100%;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--color-text);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.tab-tool-option small {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tab-tool-option:hover:not(:disabled) { background: var(--color-bg-muted); }
.tab-tool-option.active { background: var(--color-primary-soft); color: var(--color-primary); font-weight: 600; }
.tab-tool-option:disabled { opacity: 0.45; cursor: not-allowed; }
.tab-tool-sep { height: 1px; margin: 4px 6px; background: var(--color-border); }
.tab-tool-stepper {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 5px 3px 9px;
  color: var(--color-text);
  font-size: 12.5px;
}
.tab-tool-stepper > span { flex: 1; }
.tab-tool-stepper output {
  min-width: 52px;
  color: var(--color-text-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
.tab-tool-step {
  width: 24px;
  height: 22px;
  display: grid;
  place-items: center;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.tab-tool-step:hover:not(:disabled) { background: var(--color-bg-muted); color: var(--color-text); }
.tab-tool-step:disabled { opacity: 0.4; cursor: not-allowed; }
/* Menus grow out of their button. */
.tab-tool-popover,
.chat-form-popover { transform-origin: top right; }
.popover-enter-active { transition: opacity 140ms ease, transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1); }
.popover-leave-active { transition: opacity 100ms ease, transform 120ms ease; }
.popover-enter-from,
.popover-leave-to { opacity: 0; transform: translateY(-4px) scale(0.97); }
.tab-tool-segment {
  display: flex;
  flex: none;
  gap: 1px;
  padding: 1px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
}
.tab-tool-segment .tab-tool-btn { height: 22px; border-radius: 4px; }
.tab-tool-segment .tab-tool-btn.labeled { border: 0; }
.tab-tool-select {
  flex: none;
  height: 24px;
  max-width: 92px;
  padding: 0 4px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg-card);
  color: var(--color-text-secondary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.tab-tool-select:disabled { opacity: 0.5; cursor: wait; }
.tab-tool-flag { display: grid; place-items: center; flex: none; width: 22px; height: 24px; color: var(--color-warning); }
.tab-tool-info {
  flex: none;
  margin: 0 4px;
  color: var(--color-text-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tab-tool-spin { animation: tab-tool-spin 0.9s linear infinite; }
@keyframes tab-tool-spin { to { transform: rotate(360deg); } }
/* The size is secondary: it gives way to the tabs on a narrow strip. */
@container workbench-tabs (max-width: 520px) { .tab-tool-info { display: none; } }

.app-main-workbench {
  position: relative;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.workspace-view-enter-active,
.workspace-view-leave-active {
  transition: opacity 220ms ease, transform 220ms cubic-bezier(0.4, 0, 0.2, 1);
}
.workspace-view-enter-from { opacity: 0; transform: translate3d(14px, 0, 0); }
.workspace-view-leave-to { opacity: 0; transform: translate3d(-10px, 0, 0); }
.workspace-view-leave-active {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}

/* Resize the workbench once and slide a fixed-width chat surface over it.
   Animating flex widths used to reflow the editor, PDF and message history
   throughout the entire transition. Hidden chat keeps its measured width. */
.app-chat {
  flex-shrink: 0;
  position: relative;
  z-index: 1;
}
.app-chat-content {
  position: absolute;
  inset-block: 0;
  right: 0;
  width: var(--chat-content-width, 100%);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-bg-card);
  border-left: 1px solid var(--color-border);
  transition: transform 180ms ease, visibility 0s;
}
.app-chat.closed { pointer-events: none; }
.app-chat.closed .app-chat-content {
  transform: translateX(100%);
  visibility: hidden;
  transition: transform 180ms ease, visibility 0s 180ms;
}

/* Floating chat: an overlay at the right that leaves the workbench width
   alone. It starts below the tab strip so tab tools stay reachable. */
.app-chat.floating {
  position: absolute;
  top: 10px;
  right: 10px;
  bottom: 10px;
  width: min(var(--chat-content-width, 380px), calc(100% - 20px)) !important;
  min-width: 0 !important;
  z-index: 30;
  pointer-events: none;
}
.app-chat.floating.below-tabs { top: 40px; }
.app-chat.floating .app-chat-content {
  width: 100%;
  pointer-events: auto;
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--color-bg-card) 94%, transparent);
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.18), 0 2px 8px rgba(15, 23, 42, 0.08);
  backdrop-filter: blur(18px) saturate(1.15);
  -webkit-backdrop-filter: blur(18px) saturate(1.15);
  transition: transform 200ms cubic-bezier(0.2, 0.8, 0.3, 1), opacity 160ms ease, visibility 0s;
}
.app-chat.floating.closed .app-chat-content {
  transform: translateX(24px);
  opacity: 0;
  visibility: hidden;
  transition: transform 160ms ease, opacity 140ms ease, visibility 0s 160ms;
}
.chat-float-resizer {
  position: absolute;
  top: 12px;
  bottom: 12px;
  left: -3px;
  z-index: 25;
  width: 7px;
  cursor: col-resize;
}
.chat-float-resizer:hover { background: linear-gradient(90deg, transparent 2px, var(--color-primary-soft) 2px, var(--color-primary-soft) 5px, transparent 5px); }

/* Experimental left dock: same slot as the side panel (CSS order keeps the
   ChatPanel instance mounted when the form changes). */
.app-body > .app-rail { order: -3; }
.app-chat.dock-left { order: -2; }
.resizer.chat-left-resizer { order: -1; }
.app-chat.dock-left .app-chat-content {
  left: 0;
  right: auto;
  border-left: none;
  border-right: 1px solid var(--color-border);
}
.app-chat.dock-left.closed .app-chat-content { transform: translateX(-100%); }

.chat-form-menu { position: relative; }
.chat-form-trigger {
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}
.chat-form-trigger:hover,
.chat-form-trigger.active { background: var(--color-bg-muted); color: var(--color-text); }
.chat-form-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: -36px;
  z-index: 40;
  width: 248px;
  padding: 6px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-bg-card);
  box-shadow: var(--shadow-lg);
}
.chat-form-popover-title {
  padding: 4px 8px 6px;
  color: var(--color-text-muted);
  font-size: 11px;
}
.chat-form-option {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  padding: 7px 9px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--color-text);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.chat-form-option small { color: var(--color-text-muted); font-size: 11px; line-height: 1.35; }
.chat-form-option:hover { background: var(--color-bg-muted); }
.chat-form-option.active { background: var(--color-primary-soft); color: var(--color-primary); font-weight: 600; }
@media (prefers-reduced-motion: reduce) {
  .app-chat-content, .app-chat.closed .app-chat-content, .app-sidebar, .app-sidebar.closed { transition: none; }
}
.resizer {
  width: 4px;
  background: transparent;
  cursor: col-resize;
  flex-shrink: 0;
  transition: background var(--transition);
  z-index: 5;
}
.resizer:hover, .resizer.active { background: var(--color-primary-soft); }
:global(body.resizing-panels) .app-sidebar,
:global(body.resizing-panels) .app-chat-content {
  transition: none !important;
  will-change: auto;
}

/* ── Shared side panels ───────────────────────────────────────────────────── */

.side-panel {
  height: 100%;
  min-height: 0;
  width: 100%;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
}

.side-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border);
}

.project-workspace-header{padding:10px 12px}.project-workspace-header-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}.project-workspace-switcher{display:flex;align-items:center;gap:7px;min-width:0;flex:1}.project-workspace-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--color-text);font-size:14px;font-weight:600}.project-back-btn{width:28px;height:28px;flex:0 0 auto;border:0;border-radius:var(--radius-sm);background:transparent;color:var(--color-text-muted);font-size:17px;cursor:pointer}.project-back-btn:hover{background:var(--color-bg-muted);color:var(--color-primary)}
.side-header h2 {
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text);
  margin: 0;
}

.side-upload, .primary-btn {
  border: none;
  background: var(--color-primary);
  color: #fff;
  border-radius: var(--radius-sm);
  padding: 7px 12px;
  font-size: 13px;
  cursor: pointer;
  transition: background var(--transition), transform var(--transition);
}
.side-upload:hover, .primary-btn:hover { background: var(--color-primary-hover); }
.side-upload:active, .primary-btn:active { transform: scale(0.97); }

.category-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 8px calc(10px + var(--list-scroll-bottom-gap, 84px));
  scroll-padding-bottom: var(--list-scroll-bottom-gap, 84px);
}

.category-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 10px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  text-align: left;
  font-size: 13.5px;
  transition: background var(--transition), color var(--transition);
}
.category-item:hover { background: var(--color-bg-muted); color: var(--color-text); }
.category-item.active { background: var(--color-primary-soft); color: var(--color-primary); font-weight: 600; }

.cat-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cat-count {
  font-size: 11px;
  color: var(--color-text-muted);
}
.cat-toggle, .cat-spacer {
  width: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text-muted);
  cursor: pointer;
  user-select: none;
  line-height: 1;
}
.cat-icon {
  width: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 15px;
  line-height: 1;
}
.cat-toggle:hover { color: var(--color-text); }
.category-node { margin-bottom: 1px; }
.category-children {
  padding-left: 20px;
  position: relative;
}
.category-children::before {
  content: '';
  position: absolute;
  left: 8px;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--color-border);
  opacity: 0.5;
}
.category-item.child {
  padding-left: 8px;
  font-size: 13px;
}
.cat-rename-input {
  flex: 1;
  min-width: 0;
  padding: 2px 6px;
  border: 1px solid var(--color-primary);
  border-radius: 4px;
  background: var(--color-bg-card);
  color: var(--color-text);
  font-size: inherit;
  line-height: inherit;
  outline: none;
}
.adding-row { cursor: default; }
.adding-row:hover { background: transparent; }
.cat-context-menu {
  position: fixed;
  z-index: 200;
  min-width: 160px;
  background: var(--color-bg-card);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  box-shadow: 0 6px 20px rgba(0,0,0,0.14);
  padding: 4px;
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: var(--radius-sm);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}
.ctx-item:hover { background: var(--color-bg-muted); color: var(--color-text); }
.ctx-item.danger:hover { background: rgba(239,68,68,0.10); color: var(--color-error); }
.ctx-sep {
  height: 1px;
  background: var(--color-border);
  margin: 4px 8px;
}
.paper-ctx { min-width: 200px; }
.has-sub { position: relative; }
.has-sub::after { content: '▸'; position: absolute; right: 10px; opacity: 0.5; }
.ctx-flyout {
  min-width: 180px;
  max-height: 70vh;
  overflow-y: auto;
}
.ctx-flyout .has-sub { position: relative; }
.ctx-flyout .has-sub::after { content: ''; }

.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0,0,0,0.4);
}
.modal-card {
  background: var(--color-bg-card);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  box-shadow: 0 12px 40px rgba(0,0,0,0.18);
  padding: 24px;
  max-width: 520px;
  width: 90vw;
  max-height: 80vh;
  overflow-y: auto;
}
.modal-card h3 { margin: 0 0 16px; font-size: 18px; line-height: 1.4; }
.detail-grid { display: flex; flex-direction: column; gap: 8px; }
.detail-row { display: flex; gap: 12px; font-size: 13px; }
.detail-label { flex-shrink: 0; width: 64px; color: var(--color-text-muted); font-weight: 500; }
.detail-abstract { margin-top: 12px; font-size: 13px; }
.detail-abstract .detail-label { display: block; width: auto; margin-bottom: 4px; }
.detail-abstract p { color: var(--color-text-secondary); line-height: 1.6; margin: 0; }
.detail-actions { margin-top: 20px; display: flex; justify-content: flex-end; }

.reparse-dialog { display: flex; flex-direction: column; gap: 16px; }
.reparse-dialog-hint { margin: 0; color: var(--color-text-secondary); font-size: 13px; line-height: 1.55; }
.reparse-loading { padding: 28px 0; color: var(--color-text-muted); text-align: center; font-size: 14px; }
.reparse-paper-summary { padding: 13px 14px; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-bg-muted); }
.reparse-paper-summary h4 { margin: 0; color: var(--color-text); font-size: 14px; line-height: 1.45; }
.reparse-paper-summary p { margin: 5px 0 0; color: var(--color-text-secondary); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.reparse-status-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.reparse-status-grid > div { display: flex; flex-direction: column; gap: 3px; padding: 9px 10px; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-bg); min-width: 0; }
.reparse-status-grid span { color: var(--color-text-muted); font-size: 11px; }
.reparse-status-grid strong { overflow: hidden; color: var(--color-text-secondary); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.reparse-status-grid strong.ready { color: var(--color-success, #16a34a); }
.reparse-selection-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.reparse-selection-toolbar button { padding: 5px 9px; border: 1px solid var(--color-border); border-radius: 6px; background: var(--color-bg); color: var(--color-text-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.reparse-selection-toolbar button:hover { border-color: var(--color-primary); color: var(--color-primary); }
.reparse-selection-toolbar span { margin-left: auto; color: var(--color-text-muted); font-size: 12px; }
.reparse-action-list { display: flex; flex-direction: column; gap: 8px; }
.reparse-action-option { display: flex; align-items: flex-start; gap: 10px; padding: 11px 12px; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-bg); cursor: pointer; transition: border-color var(--transition), background var(--transition); }
.reparse-action-option.selected { border-color: var(--color-primary); background: var(--color-primary-soft); }
.reparse-action-option.disabled { opacity: .58; cursor: not-allowed; }
.reparse-action-option input { width: 16px; height: 16px; margin: 1px 0 0; flex: 0 0 auto; cursor: inherit; }
.reparse-action-option span { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.reparse-action-option strong { color: var(--color-text); font-size: 13px; }
.reparse-action-option small { color: var(--color-text-secondary); font-size: 12px; line-height: 1.45; }
.reparse-dependency-hint, .reparse-error { margin: 0; font-size: 12px; line-height: 1.5; }
.reparse-dependency-hint { color: var(--color-text-muted); }
.reparse-error { color: var(--color-danger); }

.side-bottom {
  margin-top: auto;
  padding: 12px;
  border-top: 1px solid var(--color-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.settings-link {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 10px 14px;
  border: none;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  transition: all 0.2s ease;
}

.settings-link:hover,
.settings-link.active {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}

.settings-link svg {
  flex-shrink: 0;
  opacity: 0.7;
}

.settings-link:hover svg,
.settings-link.active svg {
  opacity: 1;
}

.side-mini-btn {
  border: none;
  border-radius: var(--radius-sm);
  padding: 5px 9px;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.side-mini-btn:hover:not(:disabled) { background: var(--color-primary-soft); color: var(--color-primary); }
.side-mini-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.error-text { color: var(--color-error); }
.project-file-tabs{display:flex;gap:4px;padding:8px 10px;border-bottom:1px solid var(--color-border);background:transparent}.project-file-tabs button{position:relative;flex:1;border:0;border-radius:var(--radius-sm);padding:6px 8px;background:transparent;color:var(--color-text-secondary);font-size:12px;cursor:pointer;transition:background var(--transition),color var(--transition)}.project-file-tabs button:hover{background:var(--color-bg-muted);color:var(--color-text)}.project-file-tabs button.active{background:var(--color-primary-soft);color:var(--color-primary);font-weight:600}.project-sidebar-tools{flex:1;min-height:0;overflow:hidden;background:transparent}.project-sidebar-tools :deep(.project-tools-panel){padding:14px 10px;background:transparent}.project-sidebar-tools :deep(.project-tools-header){margin-bottom:12px}.project-sidebar-tools :deep(.project-tools-header h1){font-size:17px}.project-sidebar-tools :deep(.project-tools-kicker){font-size:10px}.project-sidebar-tools :deep(.project-tools-toolbar){display:grid;grid-template-columns:1fr 1fr;gap:5px}.project-sidebar-tools :deep(.project-tools-toolbar select){grid-column:1 / -1;min-width:0}.project-sidebar-tools :deep(.project-git-row){display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:5px;align-items:center;flex-wrap:nowrap}.project-sidebar-tools :deep(.project-path-button){min-width:0;flex-basis:auto;order:initial}.project-sidebar-tools :deep(.project-git-row > button:last-child){margin-left:0}.project-sidebar-tools :deep(.project-history-row){display:flex}.project-sidebar-tools :deep(.project-row-actions){margin-top:8px}.project-sidebar-tools :deep(.project-history-preview pre){max-height:220px}
.files-inline-list {
  padding: 8px 4px calc(8px + var(--list-scroll-bottom-gap, 84px));
}
.files-inline-list.root-drop-target {
  outline: 1px dashed rgba(var(--color-primary-rgb), 0.45);
  outline-offset: -4px;
  background: rgba(var(--color-primary-rgb), 0.05);
}
.files-inline-list :deep(.file-tree) {
  padding: 0;
}
.files-inline-list :deep(.section-divider) {
  padding: 0 8px;
}
.files-inline-list > .section-divider { gap: 2px; }
.files-inline-list > .section-divider .divider-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-panel { height: 100%; min-height: 0; display: flex; flex-direction: column; position: relative; }
.workspace-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px;
  text-align: center;
  color: var(--color-text-secondary);
}
.workspace-empty.compact { min-height: 260px; flex: none; }
.project-history-compare-layer { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 28px; background: rgba(var(--color-bg-rgb), .56); backdrop-filter: blur(7px); }
.project-history-compare-dialog { display: flex; flex-direction: column; width: min(1400px, calc(100vw - 56px)); height: min(90vh, 900px); min-height: 520px; overflow: hidden; border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: color-mix(in srgb, var(--color-bg-card) 96%, transparent); box-shadow: var(--shadow-lg); }
.project-history-compare-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 18px 24px 14px; border-bottom: 1px solid var(--color-border); }
.project-history-compare-header > div { min-width: 0; }
.project-history-compare-kicker { margin-bottom: 4px; color: var(--color-primary); font-size: 10px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
.project-history-compare-header h2 { overflow: hidden; color: var(--color-text); font-size: 17px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
.project-history-compare-header p { margin-top: 5px; overflow: hidden; color: var(--color-text-muted); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.project-history-compare-close { width: 30px; height: 30px; flex: 0 0 auto; border: 0; border-radius: 50%; background: transparent; color: var(--color-text-muted); font-size: 22px; line-height: 1; cursor: pointer; }
.project-history-compare-close:hover { background: var(--color-bg-muted); color: var(--color-text); }
.project-history-compare-body { flex: 1; min-height: 0; overflow: auto; padding: 16px 24px 24px; }
.project-history-compare-summary { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 16px; color: var(--color-text-secondary); font-size: 12px; }
.project-history-compare-file-list { display: flex; flex: 1; justify-content: flex-end; gap: 6px; flex-wrap: wrap; min-width: 0; }
.project-history-compare-file-list span { max-width: 360px; overflow: hidden; padding: 4px 7px; border: 1px solid var(--color-border); border-radius: 999px; background: color-mix(in srgb, var(--color-bg-muted) 42%, transparent); color: var(--color-text-muted); font: 10px var(--font-mono, ui-monospace, monospace); text-overflow: ellipsis; white-space: nowrap; }
.project-history-compare-files { display: grid; gap: 18px; }
.project-history-compare-file { display: flex; flex-direction: column; min-height: 420px; height: min(58vh, 620px); overflow: hidden; border: 1px solid var(--color-border); border-radius: var(--radius-md, 10px); background: color-mix(in srgb, var(--color-bg-muted) 18%, transparent); }
.project-history-compare-file.collapsed { min-height: 0; height: auto; }
.project-history-compare-file.unchanged { border-color: color-mix(in srgb, var(--color-border) 70%, var(--color-text-muted)); }
.project-history-compare-file-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; padding: 10px 14px; border-bottom: 1px solid var(--color-border); background: color-mix(in srgb, var(--color-bg-muted) 42%, transparent); }
.project-history-compare-file.collapsed .project-history-compare-file-header { border-bottom: 0; }
.project-history-compare-file-header > div:first-child { display: grid; gap: 3px; min-width: 0; }
.project-history-compare-file-header strong { overflow: hidden; color: var(--color-text); font: 12px var(--font-mono, ui-monospace, monospace); text-overflow: ellipsis; white-space: nowrap; }
.project-history-compare-file-header span { color: var(--color-text-muted); font-size: 10px; }
.project-history-compare-file-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex: 0 0 auto; }
.project-history-compare-file-status { flex: 0 0 auto; padding: 3px 7px; border-radius: 999px; background: color-mix(in srgb, var(--color-error) 12%, transparent); color: var(--color-error) !important; }
.project-history-compare-file-toggle { flex: 0 0 auto; border: 1px solid var(--color-border); border-radius: var(--radius-sm); padding: 4px 8px; background: transparent; color: var(--color-text-secondary); font-size: 10px; cursor: pointer; }
.project-history-compare-file-toggle:hover { background: var(--color-bg-muted); color: var(--color-text); }
.project-history-compare-file-editor { flex: 1; min-height: 0; margin: 12px 14px 14px; }
.project-history-compare-loading,.project-history-compare-error { display: grid; place-items: center; min-height: 260px; padding: 24px; color: var(--color-text-secondary); font-size: 13px; text-align: center; }.project-history-compare-error { color: var(--color-error); }
.history-compare-enter-active,.history-compare-leave-active { transition: opacity 180ms ease; }.history-compare-enter-from,.history-compare-leave-to { opacity: 0; }
@media (max-width: 800px) { .project-history-compare-layer { padding: 12px; }.project-history-compare-dialog { width: calc(100vw - 24px); height: 92vh; min-height: 360px; }.project-history-compare-header { padding: 16px; }.project-history-compare-body { padding: 12px 16px 16px; }.project-history-compare-summary { display: block; }.project-history-compare-file-list { justify-content: flex-start; margin-top: 10px; }.project-history-compare-file-list span { max-width: 100%; }.project-history-compare-file { min-height: 360px; height: 58vh; } }
.workspace-empty .empty-icon { font-size: 42px; margin-bottom: 12px; }
.workspace-empty h2 { font-size: 18px; color: var(--color-text); margin-bottom: 8px; }
.workspace-empty p { max-width: 520px; line-height: 1.7; }
.workspace-error {
  margin: 12px 16px 0;
  padding: 9px 12px;
  border: 1px solid rgba(239, 68, 68, 0.35);
  border-radius: var(--radius);
  background: rgba(239, 68, 68, 0.08);
  color: var(--color-error);
  font-size: 13px;
}
.workspace-editor-shell { flex: 1; min-height: 0; display: flex; flex-direction: column; }
/* Unlike display:none, visibility preserves viewport geometry and rendered PDF
   pages. Background readers are inert and cannot intercept input or selection. */
.persistent-pdf-reader { position: absolute; inset: 0; min-width: 0; min-height: 0; }
.pdf-reader-background { position: absolute; inset: 0; visibility: hidden; pointer-events: none; }
.workspace-offline-notice {
  flex: 0 0 auto;
  padding: 7px 14px;
  border-bottom: 1px solid rgba(245, 158, 11, 0.25);
  background: rgba(245, 158, 11, 0.08);
  color: var(--color-warning);
  font-size: 12px;
}
.workspace-offline-tree-note { color: var(--color-warning); }
.workspace-text-editor-wrap { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--color-bg-card); }
.workspace-editor-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.workspace-editor-content-split {
  flex-direction: row;
  align-items: stretch;
}
.workspace-editor-content-split > .workspace-code-editor,
.workspace-editor-content-split > .workspace-md-preview-shell {
  width: auto;
  min-width: 0;
  min-height: 0;
}
.workspace-editor-content-split > .workspace-code-editor {
  order: 1;
  flex: var(--markdown-editor-flex) 1 0;
}
.workspace-editor-content-split > .markdown-split-divider { order: 2; }
.workspace-editor-content-split > .workspace-md-preview-shell {
  order: 3;
  flex: var(--markdown-preview-flex) 1 0;
}
.workspace-editor-content-editor-right > .workspace-code-editor { order: 3; }
.workspace-editor-content-editor-right > .workspace-md-preview-shell { order: 1; }
.workspace-latex-split {
  flex-direction: row;
  align-items: stretch;
}
.workspace-latex-split > .workspace-code-editor,
.workspace-latex-split > .workspace-latex-preview-pane {
  width: auto;
  min-width: 0;
  min-height: 0;
}
.workspace-latex-split > .workspace-code-editor {
  order: 1;
  flex: var(--latex-editor-flex) 1 0;
}
.workspace-latex-split > .latex-split-divider { order: 2; }
.workspace-latex-split > .workspace-latex-preview-pane {
  order: 3;
  flex: var(--latex-preview-flex) 1 0;
  border-left: 1px solid var(--color-border);
  background: var(--color-bg-card);
}
/* Automatic sizing: the editor takes the width its line limit needs (the
   CodeEditor publishes it), never more than 55%; the PDF gets the rest. Without
   a line limit both panes share the width equally. */
.workspace-latex-split.latex-split-auto > .workspace-code-editor {
  flex: 0 1 var(--code-editor-preferred-width, 50%);
  max-width: 55%;
}
.workspace-latex-split.latex-split-auto > .workspace-latex-preview-pane { flex: 1 1 0; }
.workspace-latex-split.latex-split-editor-right > .workspace-code-editor { order: 3; }
.workspace-latex-split.latex-split-editor-right > .workspace-latex-preview-pane {
  order: 1;
  border-left: none;
  border-right: 1px solid var(--color-border);
}
.workspace-status-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-shrink: 0;
  padding: 4px 14px;
  border-top: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent);
  background: rgba(var(--color-bg-card-rgb), 0.55);
  backdrop-filter: blur(10px) saturate(1.2);
  -webkit-backdrop-filter: blur(10px) saturate(1.2);
  color: var(--color-text-secondary);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  container: status-bar / inline-size;
  transition: color 0.15s ease, background 0.15s ease;
}
.workspace-status-bar:hover {
  background: rgba(var(--color-bg-card-rgb), 0.78);
}
.workspace-status-bar .status-spacer { flex: 1; }
.workspace-status-bar .status-hint { opacity: 0.65; }
.workspace-status-bar .status-muted { color: var(--color-text-muted); }
.workspace-status-bar .status-item {
  margin: -2px -6px;
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.workspace-status-bar .status-item:hover {
  background: rgba(var(--color-primary-rgb), 0.1);
  color: var(--color-primary);
}
.workspace-status-bar .status-save {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 500;
}
.workspace-status-bar .status-save-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-success);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-success) 18%, transparent);
  transition: background 0.2s ease, box-shadow 0.2s ease;
}
.workspace-status-bar .status-save.tone-busy .status-save-dot {
  background: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(var(--color-primary-rgb), 0.18);
  animation: status-save-pulse 1.2s ease-in-out infinite;
}
.workspace-status-bar .status-save.tone-pending .status-save-dot {
  background: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(var(--color-primary-rgb), 0.18);
}
.workspace-status-bar .status-save.tone-warn { color: var(--color-error); }
.workspace-status-bar .status-save.tone-warn .status-save-dot {
  background: var(--color-error);
  box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.18);
}
.workspace-status-bar .status-save.tone-muted .status-save-dot {
  background: var(--color-text-muted);
  box-shadow: none;
}
@keyframes status-save-pulse {
  50% { opacity: 0.45; }
}
@media (prefers-reduced-motion: reduce) {
  .workspace-status-bar .status-save.tone-busy .status-save-dot { animation: none; }
}
/* Outline: an accent pill so the jump list is easy to find. */
.workspace-status-bar .status-outline {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin: -3px 0;
  padding: 2px 10px 2px 8px;
  border: 1px solid rgba(var(--color-primary-rgb), 0.35);
  border-radius: 999px;
  background: rgba(var(--color-primary-rgb), 0.12);
  color: var(--color-primary);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.workspace-status-bar .status-outline kbd {
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(var(--color-primary-rgb), 0.12);
  font: inherit;
  font-size: 10px;
  font-weight: 500;
  opacity: 0.8;
}
.workspace-status-bar .status-outline:hover {
  border-color: var(--color-primary);
  background: var(--color-primary);
  color: #fff;
}
.workspace-status-bar .status-outline:hover kbd { background: rgba(255, 255, 255, 0.2); }
@container status-bar (max-width: 620px) {
  .workspace-status-bar .status-outline kbd { display: none; }
}
.workspace-status-bar .status-selection {
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(var(--color-primary-rgb), 0.12);
  color: var(--color-primary);
}
.md-find-bar {
  position: absolute;
  top: 0;
  right: 44px;
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 10px 0 4px;
  padding: 7px 8px;
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 12px;
  background: rgba(var(--color-bg-card-rgb), 0.9);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 6px 24px rgba(15, 23, 42, 0.14), 0 1px 3px rgba(15, 23, 42, 0.08);
  animation: md-find-in 0.16s ease;
}
@keyframes md-find-in {
  from { opacity: 0; transform: translateY(-6px); }
  to { opacity: 1; transform: translateY(0); }
}
.md-find-field {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 9px;
  background: rgba(var(--color-bg-rgb), 0.6);
  color: var(--color-text-muted);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.md-find-field:focus-within {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(var(--color-primary-rgb), 0.16);
}
.md-find-field svg { flex-shrink: 0; }
.md-find-field input {
  min-width: 0;
  width: 210px;
  padding: 7px 0;
  border: none;
  background: transparent;
  color: var(--color-text);
  font-family: inherit;
  font-size: 13.5px;
  outline: none;
}
.md-find-field input::placeholder { color: var(--color-text-muted); }
.md-find-count {
  flex-shrink: 0;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--color-bg-muted);
  color: var(--color-text-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.md-find-count:empty { display: none; }
.md-find-count.has-results {
  background: rgba(var(--color-primary-rgb), 0.12);
  color: var(--color-primary);
}
.md-find-btn {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease;
}
.md-find-btn:hover:not(:disabled) {
  background: rgba(var(--color-primary-rgb), 0.1);
  color: var(--color-primary);
}
.md-find-btn:disabled { opacity: 0.4; cursor: default; }
.md-find-btn.close:hover { background: rgba(239, 68, 68, 0.1); color: var(--color-error); }
.workspace-live-conflict {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid rgba(239, 68, 68, 0.25);
  background: rgba(239, 68, 68, 0.08);
  color: var(--color-error);
  font-size: 12px;
}
.workspace-live-conflict button {
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: var(--color-bg-card);
  color: var(--color-error);
  border-radius: var(--radius-sm);
  padding: 3px 8px;
  cursor: pointer;
}
.workspace-code-editor { flex: 1; min-height: 0; }
.workspace-md-preview-shell { flex: 1; min-width: 0; min-height: 0; display: flex; overflow: hidden; }
.markdown-split-divider,
.latex-split-divider {
  position: relative;
  z-index: 2;
  flex: 0 0 10px;
  width: 10px;
  min-width: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-bg-muted);
  cursor: col-resize;
  touch-action: none;
  user-select: none;
}
.markdown-split-divider::before,
.latex-split-divider::before {
  content: '';
  position: absolute;
  inset: 0 4px;
  border-left: 1px solid var(--color-border);
  border-right: 1px solid var(--color-border);
}
.markdown-split-divider-grip,
.latex-split-divider-grip {
  position: relative;
  z-index: 1;
  width: 3px;
  height: 34px;
  border-radius: 999px;
  background: var(--color-text-muted);
  opacity: 0.45;
  transition: opacity 0.15s ease, background 0.15s ease;
}
.markdown-split-divider:hover .markdown-split-divider-grip,
.markdown-split-divider.active .markdown-split-divider-grip,
.markdown-split-divider:focus-visible .markdown-split-divider-grip,
.latex-split-divider:hover .latex-split-divider-grip,
.latex-split-divider.active .latex-split-divider-grip,
.latex-split-divider:focus-visible .latex-split-divider-grip {
  opacity: 0.9;
  background: var(--color-primary);
}
.markdown-split-divider:focus-visible,
.latex-split-divider:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.workspace-md-preview-column { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.workspace-md-preview {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 28px 32px;
  scroll-padding-bottom: 32px;
  color: var(--color-text);
}
.workspace-md-preview-loading { display: flex; min-height: 160px; align-items: center; justify-content: center; color: var(--color-text-muted); font-size: 13px; }
.workspace-md-preview :deep(h1) { font-size: 1.7em; font-weight: 700; margin: 1.4em 0 0.7em; }
.workspace-md-preview :deep(h2) { font-size: 1.4em; font-weight: 700; margin: 1.3em 0 0.65em; padding-bottom: 0.4em; border-bottom: 1px solid var(--color-border); }
.workspace-md-preview :deep(h3) { font-size: 1.2em; font-weight: 600; margin: 1.2em 0 0.6em; }
.workspace-md-preview :deep(h4) { font-size: 1.05em; font-weight: 600; margin: 1.1em 0 0.5em; }
.workspace-md-preview :deep(:first-child) { margin-top: 0; }
.workspace-md-preview :deep(a) { color: var(--color-primary); text-decoration: underline; }
.workspace-md-preview :deep(img) { max-width: 100%; border-radius: var(--radius); }
.workspace-md-preview :deep(hr) { border: none; border-top: 1px solid var(--color-border); margin: 18px 0; }
.workspace-md-preview :deep(table) { border-collapse: collapse; margin-bottom: 12px; }
.workspace-md-preview :deep(th), .workspace-md-preview :deep(td) { border: 1px solid var(--color-border); padding: 6px 12px; }
.workspace-md-preview :deep(th) { background: var(--color-bg-muted); }
.workspace-md-preview :deep(mark[data-md-find]) {
  border-radius: 3px;
  background: rgba(var(--color-primary-rgb), 0.24);
  color: inherit;
}
.workspace-md-preview :deep(mark[data-md-find].current) {
  background: var(--color-warning);
  color: #18181b;
}
.markdown-preview-strip {
  width: 34px;
  flex: 0 0 34px;
  padding: 12px 9px;
  border-left: 1px solid var(--color-border);
  background: var(--color-bg-muted);
}
.markdown-preview-rail {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 80px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-border) 76%, transparent);
  cursor: ns-resize;
  touch-action: none;
  outline: none;
  overflow: hidden;
}
.markdown-preview-rail:focus-visible { box-shadow: 0 0 0 2px var(--color-primary); }
.markdown-preview-viewport {
  position: absolute;
  right: 0;
  left: 0;
  min-height: 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-primary) 48%, transparent);
  pointer-events: none;
}
.markdown-preview-heading {
  position: absolute;
  z-index: 1;
  left: 0;
  width: 100%;
  height: 3px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--color-text-muted);
  cursor: pointer;
}
.markdown-preview-heading.level-1 { height: 4px; background: var(--color-primary); }
.markdown-preview-heading.level-2 { background: var(--color-text-secondary); }
.markdown-preview-heading:hover, .markdown-preview-heading:focus-visible { background: var(--color-primary); outline: none; }
.workspace-preview-panel { flex: 1; min-height: 0; overflow: auto; padding: 24px; display: flex; justify-content: center; align-items: flex-start; }
.workspace-preview-panel img { max-width: 100%; height: auto; border-radius: var(--radius); box-shadow: var(--shadow-lg); background: var(--color-bg-card); }
.workspace-office-preview-wrap { flex: 1; min-height: 0; padding: 16px; background: var(--color-bg-card); }
@media (max-width: 900px) {
  .workspace-editor-content-split { flex-direction: column; }
  .workspace-editor-content-split > .workspace-md-preview-shell,
  .workspace-editor-content-split > .workspace-code-editor {
    width: 100%;
    min-height: 0;
    flex-basis: 0;
  }
  .workspace-editor-content-split > .markdown-split-divider,
  .workspace-latex-split > .latex-split-divider {
    flex: 0 0 10px;
    width: 100%;
    min-width: 0;
    height: 10px;
    min-height: 10px;
    cursor: row-resize;
  }
  .markdown-split-divider::before,
  .latex-split-divider::before {
    inset: 4px 0;
    border-top: 1px solid var(--color-border);
    border-right: none;
    border-bottom: 1px solid var(--color-border);
    border-left: none;
  }
  .markdown-split-divider-grip,
  .latex-split-divider-grip { width: 34px; height: 3px; }
}
.paper-library.settings-workspace-panel {
  overflow-y: auto;
  background:
    radial-gradient(circle at 50% -160px, color-mix(in srgb, var(--color-primary) 8%, transparent), transparent 420px),
    var(--color-bg);
}
.paper-library.ieee-workspace-panel { overflow: hidden; }
.settings-workspace-panel > .library-header {
  width: min(1080px, calc(100% - 64px));
  margin: 0 auto;
  padding: 38px 0 22px;
}
.settings-workspace-panel > .library-header h1 {
  font-size: 30px;
  font-weight: 740;
  letter-spacing: -0.04em;
}
.settings-workspace-panel > .library-header p {
  margin-top: 7px;
  font-size: 14px;
}
.settings-workspace-panel :deep(.settings-content) {
  width: min(1080px, calc(100% - 64px));
  max-width: none;
  padding: 0 0 52px;
}
.settings-inline-list {
  padding: 12px 10px calc(12px + var(--list-scroll-bottom-gap, 84px));
}
.settings-inline-list .category-item {
  min-height: 44px;
  gap: 11px;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 14px;
}
.settings-inline-list .category-item + .category-item { margin-top: 3px; }
.settings-inline-list .category-item.active {
  box-shadow: inset 3px 0 0 var(--color-primary);
}
.settings-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  font-size: 15px;
  filter: saturate(0.82);
}
.settings-item-arrow {
  flex-shrink: 0;
  color: var(--color-text-muted);
  opacity: 0;
  transform: translateX(-3px);
  transition: opacity var(--transition), transform var(--transition);
}
.settings-inline-list .category-item:hover .settings-item-arrow,
.settings-inline-list .category-item.active .settings-item-arrow {
  opacity: 1;
  transform: translateX(0);
}

/* ── Notes side ───────────────────────────────────────────────────────────── */

.notes-side-header {
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.notes-side-header h2 {
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text);
  margin: 0;
}

.note-count {
  font-size: 12px;
  color: var(--color-text-muted);
}
.back-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  cursor: pointer;
  font-size: 13px;
}
.back-btn:hover { color: var(--color-primary); }
.note-count { font-size: 12px; color: var(--color-text-muted); }
.note-paper-title {
  padding: 10px 14px;
  border-bottom: 1px solid var(--color-border);
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text);
  line-height: 1.45;
  word-break: break-word;
  overflow-wrap: break-word;
}
.notes-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 10px calc(10px + var(--list-scroll-bottom-gap, 84px));
  scroll-padding-bottom: var(--list-scroll-bottom-gap, 84px);
}
.note-card {
  display: block;
  width: 100%;
  border: 1px solid var(--color-border);
  background: var(--color-bg-muted);
  border-radius: var(--radius-sm);
  padding: 10px;
  margin-bottom: 8px;
  text-align: left;
  cursor: default;
  transition: border-color var(--transition), background var(--transition);
}
.note-card:hover { border-color: var(--color-primary); background: var(--color-bg-card); }
.note-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 7px;
}
.note-tag { font-size: 11px; color: var(--color-text-muted); }
.note-actions { display: flex; gap: 4px; }
.note-actions button {
  border: none;
  background: transparent;
  color: var(--color-text-muted);
  font-size: 11px;
  border-radius: 4px;
  padding: 2px 4px;
  cursor: pointer;
}
.note-actions button:hover { color: var(--color-primary); background: var(--color-bg-muted); }
.note-actions button.danger:hover { color: var(--color-error); }
.note-quote {
  margin: 0 0 7px;
  padding: 7px 9px;
  border-left: 3px solid var(--color-warning);
  background: rgba(245, 158, 11, 0.10);
  border-radius: 0 5px 5px 0;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.6;
  cursor: text;
  user-select: text;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.note-content {
  color: var(--color-text);
  font-size: 14px;
  line-height: 1.7;
  word-break: break-word;
  overflow-wrap: anywhere;
  cursor: text;
  user-select: text;
}
.note-content :deep(p) { margin-bottom: 6px; }
.note-content :deep(p:last-child) { margin-bottom: 0; }
.note-content :deep(code) {
  background: var(--color-bg-muted);
  padding: 1px 4px;
  border-radius: 3px;
  font-size: 13px;
}
.note-content :deep(pre) {
  background: var(--color-bg-muted);
  padding: 8px;
  border-radius: var(--radius-sm);
  overflow-x: auto;
  margin-bottom: 6px;
}
.note-content :deep(pre code) { padding: 0; background: none; }
.note-content :deep(ul), .note-content :deep(ol) { padding-left: 18px; margin-bottom: 6px; }
.note-content :deep(blockquote) {
  border-left: 3px solid var(--color-primary);
  padding-left: 10px;
  margin: 0 0 6px;
  color: var(--color-text-muted);
}
.note-content :deep(a) { color: var(--color-primary); text-decoration: none; }
.note-content :deep(a:hover) { text-decoration: underline; }
.note-edit {
  width: 100%;
  padding: 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-card);
  color: var(--color-text);
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  font-family: inherit;
  min-height: 240px;
}
.note-edit:focus { outline: none; border-color: var(--color-primary); }
.note-edit-actions { display: flex; gap: 8px; margin-top: 8px; }
.save-note-btn, .cancel-note-btn {
  border: none;
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}
.save-note-btn { background: var(--color-primary); color: white; }
.cancel-note-btn { background: var(--color-bg-muted); color: var(--color-text-secondary); }
.note-input {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-top: 1px solid var(--color-border);
}
.note-input textarea {
  width: 100%;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-muted);
  color: var(--color-text);
  font-size: 14px;
  line-height: 1.6;
  padding: 8px;
  resize: vertical;
  font-family: inherit;
}
.note-input textarea:focus { outline: none; border-color: var(--color-primary); background: var(--color-bg-card); }
.note-input button {
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-primary);
  color: #fff;
  padding: 7px 10px;
  font-size: 13px;
  cursor: pointer;
}
.note-input button:disabled { opacity: 0.45; cursor: default; }
.side-empty {
  padding: 24px 10px;
  color: var(--color-text-muted);
  text-align: center;
  font-size: 13px;
}

/* ── Paper library center ─────────────────────────────────────────────────── */

.paper-library {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-bg);
}

.library-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 24px 28px 16px;
  transition: padding var(--transition);
}
.library-header h1 {
  font-size: 24px;
  font-weight: 700;
  color: var(--color-text);
  letter-spacing: -0.03em;
  transition: font-size var(--transition);
}
.library-header p {
  margin-top: 4px;
  font-size: 13px;
  color: var(--color-text-muted);
  max-height: 22px;
  overflow: hidden;
  transition: opacity var(--transition), max-height var(--transition), margin-top var(--transition);
}
/* Scrolled: collapse into a slim sticky-feeling bar so the list gets more room. */
.library-header.condensed { padding: 10px 28px; }
.library-header.condensed h1 { font-size: 16px; }
.library-header.condensed p { opacity: 0; max-height: 0; margin-top: 0; }
.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}
.ranking-filters {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ranking-filter {
  height: 32px;
  padding: 0 26px 0 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-card);
  color: var(--color-text-secondary);
  font-size: 12px;
  cursor: pointer;
  appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg width='10' height='6' viewBox='0 0 10 6' fill='none' xmlns='http://www.w3.org/2000/svg'%3E%3Cpath d='M1 1L5 5L9 1' stroke='%239ca3af' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 9px center;
}
.ranking-filter:hover,
.ranking-filter:focus {
  outline: none;
  border-color: var(--color-primary);
  color: var(--color-text);
}
.library-search {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 28px 16px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-bg-card);
  color: var(--color-text-muted);
}
.library-search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-text);
  font-size: 14px;
}
.paper-table {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 28px calc(28px + var(--list-scroll-bottom-gap, 84px));
  scroll-padding-bottom: var(--list-scroll-bottom-gap, 84px);
}
.batch-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  margin: 0 28px 12px;
  background: var(--color-bg-card);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  gap: 16px;
}
.paper-row {
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 20px;
  width: 100%;
  padding: 16px 18px;
  margin-bottom: 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  background: var(--color-bg-card);
  text-align: left;
  cursor: pointer;
  transition: transform var(--transition), box-shadow var(--transition), border-color var(--transition);
}
.paper-row:hover {
  transform: translateY(-1px);
  border-color: var(--color-primary);
  box-shadow: var(--shadow);
}
.paper-row.selected {
  border-color: var(--color-primary);
  background: var(--color-primary-soft);
}
.paper-checkbox {
  display: flex;
  align-items: center;
  padding-right: 12px;
}
.paper-checkbox input[type="checkbox"] {
  width: 18px;
  height: 18px;
  cursor: pointer;
}
.batch-info {
  display: flex;
  align-items: center;
  gap: 12px;
}
.batch-checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 14px;
  color: var(--color-text);
}
.batch-checkbox input[type="checkbox"] {
  width: 18px;
  height: 18px;
  cursor: pointer;
}
.batch-actions {
  display: flex;
  gap: 8px;
}
.batch-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  color: var(--color-text);
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--transition);
}
.batch-btn svg {
  flex-shrink: 0;
  stroke: currentColor;
}
.batch-btn:hover:not(:disabled) {
  background: var(--color-bg-muted);
  border-color: var(--color-primary);
  transform: translateY(-1px);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}
.batch-btn.danger {
  color: #ffffff !important;
  border-color: var(--color-danger);
  background: var(--color-danger);
}
.batch-btn.danger svg {
  stroke: #ffffff !important;
}
.batch-btn.danger:hover:not(:disabled) {
  background: #dc2626;
  border-color: #dc2626;
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(239, 68, 68, 0.4);
}
.batch-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.secondary-btn {
  padding: 8px 16px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  color: var(--color-text);
  border-radius: var(--radius-sm);
  font-size: 13px;
  cursor: pointer;
  transition: all var(--transition);
}
.secondary-btn:hover {
  background: var(--color-bg-muted);
  border-color: var(--color-primary);
}
.move-dialog-content {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 4px 0;
}
.move-dialog-hint {
  margin: 0;
  color: var(--color-text);
  font-size: 14px;
}
.paper-row-main {
  flex: 1;
  min-width: 0;
}
.paper-row-main h3 {
  font-size: 15px;
  font-weight: 650;
  color: var(--color-text);
  line-height: 1.45;
  word-break: break-word;
  overflow-wrap: break-word;
}
.paper-authors {
  margin-top: 5px;
  color: var(--color-text-muted);
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.paper-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--color-text-muted);
}
.paper-venue {
  color: var(--color-text-secondary);
  font-weight: 500;
}
.paper-date {
  color: var(--color-text-muted);
}
.paper-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.paper-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  border-radius: 4px;
  font-size: 11px;
}
.paper-tag.more {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}
.paper-abstract-wrap {
  margin-top: 8px;
}
.paper-abstract {
  margin: 0;
  color: var(--color-text-secondary);
  /* Keep library abstracts visually consistent with IEEE journal cards. */
  font-size: 15px;
  line-height: normal;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.paper-abstract.expanded {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}
.abstract-toggle {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  margin-top: 2px;
  display: inline-block;
}
.abstract-toggle:hover {
  text-decoration: underline;
}
.paper-row-side {
  width: 80px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.category-pill, .badge {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 3px 7px;
  border-radius: 999px;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.category-pill { background: var(--color-bg-muted); color: var(--color-text-muted); }
.badge { background: var(--color-bg-muted); color: var(--color-text-muted); }
.badge-completed { background: rgba(34, 197, 94, 0.12); color: #16a34a; }
.badge-processing { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
.badge-failed { background: rgba(239, 68, 68, 0.12); color: #dc2626; }
.paper-actions {
  margin-top: auto;
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.15s;
}
.paper-row:hover .paper-actions {
  opacity: 1;
}
.paper-action-btn {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  border-radius: 4px;
}
.paper-action-btn:hover {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}
.paper-action-btn.danger {
  background: rgba(239, 68, 68, 0.12);
  color: var(--color-error);
}
.paper-action-btn.danger:hover {
  background: rgba(239, 68, 68, 0.25);
}
.library-empty {
  padding: 48px 16px;
  text-align: center;
  color: var(--color-text-muted);
  font-size: 14px;
}

/* ── Search Categories Section ────────────────────────────────────────────── */

.search-categories-section {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--color-border);
}

.section-divider {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px 8px;
}

.divider-text {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-text-muted);
}

.add-search-cat-btn {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--color-text-muted);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: all var(--transition);
}

.add-search-cat-btn:hover:not(:disabled) {
  background: var(--color-bg-muted);
  color: var(--color-primary);
}
.add-search-cat-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.visually-hidden-input {
  position: fixed;
  left: -9999px;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.search-category-item {
  margin-bottom: 1px;
}

/* ── Paper Detail Content ────────────────────────────────────────────────── */

.paper-detail-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.detail-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--color-text);
  margin: 0;
  line-height: 1.4;
}

.detail-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.detail-row {
  display: flex;
  gap: 12px;
  font-size: 14px;
  align-items: baseline;
}

.detail-label {
  flex-shrink: 0;
  width: 70px;
  color: var(--color-text-muted);
  font-weight: 500;
  font-size: 13px;
}

.detail-abstract {
  padding-top: 16px;
  border-top: 1px solid var(--color-border);
}

.detail-abstract .detail-label {
  display: block;
  width: auto;
  margin-bottom: 8px;
  font-weight: 600;
}

.detail-abstract p {
  color: var(--color-text-secondary);
  line-height: 1.7;
  margin: 0;
  font-size: 14px;
}

/* ── Buttons ─────────────────────────────────────────────────────────────── */

.btn {
  padding: 9px 18px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.2s ease;
  font-family: inherit;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.btn-ghost {
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-text-secondary);
}

.btn-ghost:hover {
  background: var(--color-bg-muted);
  border-color: var(--color-border-hover);
}

.btn-primary {
  border: none;
  background: var(--color-primary);
  color: white;
  text-decoration: none;
}

.btn-primary:hover {
  background: var(--color-primary-hover);
  transform: translateY(-1px);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
}
.btn:active { transform: translateY(0) scale(0.98); }

/* ── Mobile ───────────────────────────────────────────────────────────────── */

.mobile-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  z-index: 30;
  animation: fade-in 0.2s ease;
}

@keyframes fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.mobile-drawer {
  position: fixed;
  top: var(--header-height);
  bottom: 0;
  z-index: 40;
  width: min(92vw, 390px) !important;
  max-width: 390px !important;
  min-width: 0 !important;
  animation: slide-in 0.2s ease;
  box-shadow: var(--shadow-lg);
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

:global(body[data-app-background="on"]) .app-sidebar.mobile-drawer,
:global(body[data-app-background="on"]) .app-chat.mobile-drawer .app-chat-content {
  background: rgba(var(--mask-rgb), var(--mask-opacity-card)) !important;
}

.app-chat.mobile-drawer {
  right: 0;
  left: auto;
  border-left: 1px solid var(--color-border);
  border-right: none;
}

@keyframes slide-in {
  from { transform: translateX(-100%); }
  to { transform: translateX(0); }
}

.app-chat.mobile-drawer { animation: slide-in-right 0.2s ease; }

@keyframes slide-in-right {
  from { transform: translateX(100%); }
  to { transform: translateX(0); }
}

/* ── Responsive ───────────────────────────────────────────────────────────── */

@media (max-width: 900px) {
  .workspace-latex-split { flex-direction: column; }
  .workspace-latex-split > .workspace-code-editor,
  .workspace-latex-split > .workspace-latex-preview-pane {
    width: 100%;
    flex-basis: 0;
  }
  .workspace-latex-split.latex-split-auto > .workspace-code-editor {
    flex: 1 1 0;
    max-width: none;
  }
  .workspace-latex-split > .latex-split-divider {
    flex: 0 0 10px;
    width: 100%;
    min-width: 0;
    height: 10px;
    min-height: 10px;
    cursor: row-resize;
  }
  .workspace-latex-split > .workspace-latex-preview-pane {
    border-top: 1px solid var(--color-border);
    border-left: none;
  }
  .workspace-latex-split.latex-split-editor-right > .workspace-latex-preview-pane {
    border-top: none;
    border-right: none;
    border-bottom: 1px solid var(--color-border);
  }
  .latex-split-divider::before {
    inset: 4px 0;
    border-top: 1px solid var(--color-border);
    border-right: none;
    border-bottom: 1px solid var(--color-border);
    border-left: none;
  }
  .latex-split-divider-grip { width: 34px; height: 3px; }
}

@media (max-width: 768px) {
  .app-header {
    grid-template-columns: auto minmax(0, 1fr) auto;
    column-gap: 4px;
  }
  .app-sidebar, .app-chat { border: none; }
  .brand { display: none; }
  .header-left { width: auto; gap: 0; }
  .header-right { width: auto; gap: 0; }
  .library-header {
    padding: 18px 16px 12px;
    align-items: flex-start;
    flex-direction: column;
  }
  .header-actions {
    width: 100%;
    flex-wrap: wrap;
  }
  .ranking-filters {
    width: 100%;
  }
  .ranking-filter {
    flex: 1;
    min-width: 0;
  }
  .library-header h1 { font-size: 20px; }
  .settings-workspace-panel > .library-header {
    width: calc(100% - 32px);
    padding: 24px 0 16px;
  }
  .settings-workspace-panel > .library-header h1 { font-size: 24px; }
  .settings-workspace-panel :deep(.settings-content) {
    width: calc(100% - 32px);
    padding-bottom: 32px;
  }
  .library-search { margin: 0 16px 12px; }
  .paper-table { padding: 0 16px 16px; }
  .paper-row {
    flex-direction: column;
    gap: 10px;
    padding: 14px;
  }
  .paper-row-side {
    width: 100%;
    flex-direction: row;
    align-items: center;
    justify-content: flex-start;
  }
  .paper-delete { margin-left: auto; margin-top: 0; }
}

@media (max-width: 480px) {
  .app-header { padding: 0 8px; }
  .primary-btn { padding: 7px 10px; }
}

/* ── Installed PWA title-bar integration ───────────────────────────────────
   In Window Controls Overlay mode the app header becomes the draggable title
   bar. The dynamic insets reserve the system controls on either the left
   (macOS-style) or right (Windows/Linux-style), so app actions stay clickable. */
@media (display-mode: window-controls-overlay) {
  .app-layout {
    --header-height: max(48px, env(titlebar-area-height, 48px));
  }

  .app-header {
    padding-left: max(12px, env(titlebar-area-x, 0px));
    padding-right: max(
      12px,
      calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw))
    );
    app-region: drag;
    -webkit-app-region: drag;
  }

  .app-header :is(
    button,
    a,
    input,
    select,
    textarea,
    [role='button'],
    [role='listbox'],
    [contenteditable='true']
  ) {
    app-region: no-drag;
    -webkit-app-region: no-drag;
  }
}


.workspace-sidebar-enter-active,.workspace-sidebar-leave-active{transition:opacity 180ms ease,transform 180ms ease}.workspace-sidebar-enter-from{opacity:0;transform:translateX(-10px)}.workspace-sidebar-leave-to{opacity:0;transform:translateX(-10px)}
</style>
