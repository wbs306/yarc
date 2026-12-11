<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import type { IeeeJournalConfig, PaperSource, SearchPaper } from '@yarc/shared'
import Checkbox from '../ui/Checkbox.vue'
import { usePaperStore } from '@/stores/paper'
import { usePrefsStore } from '@/stores/prefs'
import { useApi } from '@/composables/useApi'
import { PAPER_JOB_STAGES, applyPaperJobEvent, countPaperJobs, taskTypeLabel, type PaperJobMap } from '@/lib/paper-job-status'

const prefs = usePrefsStore()
const paperStore = usePaperStore()
const api = useApi()

const props = defineProps<{
  autofocus?: boolean
  /**
   * Inside the quick-open palette: the filters and results render inline
   * below the field (always shown) instead of a dropdown under the top bar.
   */
  embedded?: boolean
  /** Show the import / summary status chips here (e.g. the tab strip) instead of in the field. */
  statusTarget?: HTMLElement | null
}>()

interface SearchFilters {
  source: PaperSource
  field: 'all' | 'title' | 'author' | 'year' | 'journal'
  yearFrom?: number
  yearTo?: number
  journalId?: string
  ieeeSort: 'relevance' | 'newest'
  sortBy: 'relevance' | 'year_desc' | 'year_asc' | 'title_asc'
}

type SearchResult = SearchPaper & { saved?: boolean }

const emit = defineEmits<{
  (e: 'select', paper: SearchResult): void
  (e: 'save', papers: SearchResult[]): void
  (e: 'importPdf', papers: SearchResult[]): void
  (e: 'readPdf', paper: SearchResult): void
  /** Embedded: Esc with an empty field. */
  (e: 'dismiss'): void
  /** Embedded: Backspace with an empty field (back to file search). */
  (e: 'back'): void
  /** Embedded: results arrived from the agent; the host should show them. */
  (e: 'reveal'): void
}>()

const isExpanded = ref(false)
// Embedded in the palette the filters and results are always shown.
const resultsOpen = computed(() => props.embedded || isExpanded.value)
const dropdownRef = ref<HTMLDivElement>()
const dropdownStyle = ref<Record<string, string>>({})

const updateDropdownStyle = () => {
  if (props.embedded) {
    dropdownStyle.value = {}
    return
  }
  if (!containerRef.value) return
  const rect = containerRef.value.getBoundingClientRect()
  dropdownStyle.value = {
    position: 'fixed',
    top: rect.bottom + 'px',
    left: rect.left + 'px',
    width: rect.width + 'px',
  }
}
const query = ref('')
const loading = ref(false)
const results = ref<SearchResult[]>([])
const total = ref(0)
const searchError = ref('')
const page = ref(1)
const pageSize = computed(() => prefs.searchPageSize)
const searchInput = ref<HTMLInputElement>()
const containerRef = ref<HTMLDivElement>()

const filters = ref<SearchFilters>({
  source: prefs.searchSource,
  field: 'all',
  ieeeSort: 'relevance',
  sortBy: 'relevance'
})

const ieeeJournals = ref<IeeeJournalConfig[]>([])
const ieeeJournalsError = ref('')

const loadIeeeJournals = async () => {
  try {
    const response = await api.getIeeeJournalBrowserPreferences()
    ieeeJournals.value = response.preferences.journals || []
  } catch (err) {
    ieeeJournalsError.value = (err as Error).message || '无法加载已配置 IEEE 期刊'
  }
}

// Keep the search box source and the saved default in sync both ways.
watch(() => prefs.searchSource, (v) => { if (filters.value.source !== v) filters.value.source = v })
watch(() => filters.value.source, (v) => { prefs.searchSource = v })

const selectedPapers = ref<Set<string>>(new Set())
const expandedAbstracts = ref<Set<string>>(new Set())
const savableResults = computed(() => results.value.filter((paper) => paper.source !== 'local'))
const hasSavableResults = computed(() => savableResults.value.length > 0)
const allSavableSelected = computed(() =>
  savableResults.value.length > 0 && savableResults.value.every((paper) => selectedPapers.value.has(paper.id))
)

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

const sources = [
  { id: 'semantic_scholar', label: 'Semantic Scholar', icon: '🔬' },
  { id: 'ieee', label: 'IEEE Xplore', icon: '⚡' },
  { id: 'local', label: '本地文献', icon: '📁' }
]

const fields = [
  { id: 'all', label: '全部' },
  { id: 'title', label: '标题' },
  { id: 'author', label: '作者' },
  { id: 'year', label: '年份' },
  { id: 'journal', label: '期刊' }
]

const sortOptions = [
  { id: 'relevance', label: '相关性' },
  { id: 'year_desc', label: '最新' },
  { id: 'year_asc', label: '最早' },
  { id: 'title_asc', label: '标题' }
]

const canSearch = computed(() => !!query.value.trim())

const expand = (focusInput = true) => {
  showTaskFailures.value = false
  isExpanded.value = true
  updateDropdownStyle()
  if (!focusInput) return
  nextTick(() => {
    searchInput.value?.focus()
  })
}

const handleSearchMainClick = (e: MouseEvent) => {
  expand(e.target !== searchInput.value)
}

const handleClickOutside = (e: MouseEvent) => {
  const target = e.target as Node
  const inContainer = containerRef.value?.contains(target)
  const inDropdown = dropdownRef.value?.contains(target)
  if (!inContainer && !inDropdown) {
    isExpanded.value = false
  }
}

const applyAgentSearchResults = (event: Event) => {
  const detail = (event as CustomEvent).detail || {}
  query.value = detail.query || query.value
  const source = detail.source
  if (source === 'local' || source === 'ieee' || source === 'semantic_scholar') filters.value.source = source
  const field = detail.field
  if (field === 'all' || field === 'title' || field === 'author' || field === 'year' || field === 'journal') filters.value.field = field
  page.value = Number(detail.page || 1)
  results.value = Array.isArray(detail.papers) ? detail.papers : []
  total.value = Number(detail.total || results.value.length)
  selectedPapers.value.clear()
  expandedAbstracts.value.clear()
  expand(false)
  if (props.embedded) emit('reveal')
}

const search = async () => {
  if (!canSearch.value) return
  isExpanded.value = true
  
  loading.value = true
  searchError.value = ''
  try {
    const params = new URLSearchParams({
      q: query.value,
      source: filters.value.source,
      field: filters.value.field,
      page: page.value.toString(),
      limit: pageSize.value.toString()
    })
    
    if (filters.value.yearFrom) params.append('year_from', filters.value.yearFrom.toString())
    if (filters.value.yearTo) params.append('year_to', filters.value.yearTo.toString())
    if (filters.value.source === 'ieee') {
      params.append('ieee_mode', 'search')
      params.append('sort', filters.value.ieeeSort)
      if (filters.value.journalId) params.append('journal_id', filters.value.journalId)
    }
    
    const res = await fetch(`/api/search?${params}`)
    const data = await res.json()
    if (!res.ok) throw new Error(data?.error?.message || `搜索失败（HTTP ${res.status}）`)
    
    results.value = data.papers || []
    total.value = data.total || 0
    selectedPapers.value.clear()
    expandedAbstracts.value.clear()
  } catch (err) {
    console.error('Search failed:', err)
    searchError.value = (err as Error).message || '搜索失败'
    results.value = []
    total.value = 0
  } finally {
    loading.value = false
  }
}

const toggleSelectPaper = (paperId: string) => {
  const paper = results.value.find((item) => item.id === paperId)
  if (!paper || paper.source === 'local') return
  if (selectedPapers.value.has(paperId)) {
    selectedPapers.value.delete(paperId)
  } else {
    selectedPapers.value.add(paperId)
  }
}

const selectAll = () => {
  const savableIds = savableResults.value.map((paper) => paper.id)
  if (savableIds.length > 0 && savableIds.every((id) => selectedPapers.value.has(id))) {
    savableIds.forEach((id) => selectedPapers.value.delete(id))
  } else {
    savableIds.forEach((id) => selectedPapers.value.add(id))
  }
}

const saveSelected = () => {
  const selected = savableResults.value.filter(paper => selectedPapers.value.has(paper.id))
  if (!selected.length) return
  emit('save', selected)
  selectedPapers.value.clear()
}

const saveSingle = (paper: SearchResult) => {
  if (paper.source === 'local') return
  emit('save', [paper])
}

const importSelectedPdfs = () => {
  const selected = savableResults.value.filter(paper => selectedPapers.value.has(paper.id))
  if (!selected.length) return
  emit('importPdf', selected)
}

const importSinglePdf = (paper: SearchResult) => {
  if (paper.source === 'local') return
  emit('importPdf', [paper])
}

const temporaryPdfSource = (paper: SearchResult) => paper.pdfUrl || paper.openAccessPdf?.url || null

const readPdf = (paper: SearchResult) => {
  if (temporaryPdfSource(paper)) emit('readPdf', paper)
}

const handleKeydown = (e: KeyboardEvent) => {
  if (e.isComposing) return
  if (e.key === 'Enter') {
    page.value = 1
    search()
  }
  if (e.key === 'Escape') {
    if (query.value) {
      // Embedded: the palette must not close as well.
      if (props.embedded) e.stopPropagation()
      query.value = ''
      results.value = []
      total.value = 0
      searchError.value = ''
    } else if (props.embedded) {
      emit('dismiss')
    } else {
      isExpanded.value = false
    }
  }
  if (e.key === 'Backspace' && props.embedded && !query.value) emit('back')
}

const nextPage = () => { if (page.value * pageSize.value < total.value) { page.value++; search() } }
const prevPage = () => { if (page.value > 1) { page.value--; search() } }
const totalPages = computed(() => Math.ceil(total.value / pageSize.value))

const sortedResults = computed(() => {
  const sorted = [...results.value]
  switch (filters.value.sortBy) {
    case 'year_desc': sorted.sort((a, b) => (b.year || 0) - (a.year || 0)); break
    case 'year_asc': sorted.sort((a, b) => (a.year || 0) - (b.year || 0)); break
    case 'title_asc': sorted.sort((a, b) => a.title.localeCompare(b.title)); break
  }
  return sorted
})

interface ImportFailure {
  id?: string
  title?: string
  message: string
}

interface TaskFailure {
  key: string
  title: string
  stage: string
  message: string
}

type FailureScope = 'import' | 'processing' | 'summary' | 'paperJobs'

interface ImportJobStatus {
  jobId: string
  status: string
  total: number
  completed: number
  failed: number
  errors: ImportFailure[]
  at?: string
}

interface ImportedPaperProcessing {
  paperId: string
  jobId?: string
  title?: string
  parseStatus: string
  embeddingStatus: string
  parseError?: string
  embeddingError?: string
  failed: boolean
  at?: string
}

interface PaperTaskStatus {
  paperId: string
  status: string
  error?: string
  failed: boolean
  at?: string
}

const terminalJobStatuses = new Set(['completed', 'failed'])
const importJobs = ref<Record<string, ImportJobStatus>>({})
const importedPaperProcessing = ref<Record<string, ImportedPaperProcessing>>({})
const summaryTasks = ref<Record<string, PaperTaskStatus>>({})
// Parse/embedding/metadata jobs outside the import flow (upload, reparse, batch actions).
const paperJobs = ref<PaperJobMap>({})
const activeImportJobs = computed(() => Object.values(importJobs.value)
  .filter((job) => !terminalJobStatuses.has(job.status))
)
const isPaperProcessingDone = (paper: ImportedPaperProcessing) =>
  paper.parseStatus === 'failed' || (terminalJobStatuses.has(paper.parseStatus) && terminalJobStatuses.has(paper.embeddingStatus))
const activeImportedPaperProcessing = computed(() => Object.values(importedPaperProcessing.value)
  .filter((paper) => !isPaperProcessingDone(paper))
)
const activeProcessingJobIds = computed(() => new Set(
  activeImportedPaperProcessing.value.map((paper) => paper.jobId).filter((jobId): jobId is string => !!jobId)
))
const visibleImportedPaperProcessing = computed(() => Object.values(importedPaperProcessing.value)
  .filter((paper) => paper.jobId ? activeProcessingJobIds.value.has(paper.jobId) : !isPaperProcessingDone(paper))
)
const processingDoneCount = computed(() => visibleImportedPaperProcessing.value
  .filter((paper) => isPaperProcessingDone(paper)).length
)
const processingFailedCount = computed(() => visibleImportedPaperProcessing.value
  .filter((paper) => paper.failed).length
)
const activeSummaryTasks = computed(() => Object.values(summaryTasks.value)
  .filter((task) => !terminalJobStatuses.has(task.status))
)
const summaryDoneCount = computed(() => Object.values(summaryTasks.value)
  .filter((task) => terminalJobStatuses.has(task.status)).length
)
const summaryFailedCount = computed(() => Object.values(summaryTasks.value)
  .filter((task) => task.failed).length
)
const paperJobCounts = computed(() => countPaperJobs(paperJobs.value))
const activeTaskSummary = computed(() => {
  if (activeImportJobs.value.length) {
    return {
      scope: 'import' as const,
      label: '导入',
      title: 'PDF 正在导入，后续会继续排队解析和生成向量',
      completed: activeImportJobs.value.reduce((sum, job) => sum + job.completed, 0),
      total: activeImportJobs.value.reduce((sum, job) => sum + job.total, 0),
      failed: activeImportJobs.value.reduce((sum, job) => sum + job.failed, 0),
    }
  }
  if (activeImportedPaperProcessing.value.length) {
    return {
      scope: 'processing' as const,
      label: '队列',
      title: 'PDF 已入库，正在排队/执行 MinerU 解析和向量生成',
      completed: processingDoneCount.value,
      total: visibleImportedPaperProcessing.value.length,
      failed: processingFailedCount.value,
    }
  }
  if (paperJobCounts.value.active) {
    return {
      scope: 'paperJobs' as const,
      label: '解析',
      title: 'MinerU 解析、向量生成或元数据任务正在后台队列中执行',
      completed: paperJobCounts.value.finished,
      total: paperJobCounts.value.total,
      failed: paperJobCounts.value.failed,
    }
  }
  if (activeSummaryTasks.value.length) {
    return {
      scope: 'summary' as const,
      label: '总结',
      title: '论文总结任务正在后台队列中执行；LLM 总结已限制为单任务并发',
      completed: summaryDoneCount.value,
      total: Object.keys(summaryTasks.value).length,
      failed: summaryFailedCount.value,
    }
  }
  return null
})
const latestFinishedImportJob = computed(() => Object.values(importJobs.value)
  .filter((job) => terminalJobStatuses.has(job.status))
  .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0]
)
const latestFinishedFailedCount = computed(() => {
  const job = latestFinishedImportJob.value
  if (!job) return 0
  const paperFailures = Object.values(importedPaperProcessing.value)
    .filter((paper) => paper.jobId === job.jobId && paper.failed)
    .length
  return job.failed + paperFailures
})
const latestFinishedPaperJobs = computed(() => {
  if (!paperJobCounts.value.total || paperJobCounts.value.active) return null
  return paperJobCounts.value
})
const latestFinishedSummary = computed(() => {
  const values = Object.values(summaryTasks.value)
  if (!values.length || values.some((task) => !terminalJobStatuses.has(task.status))) return null
  return {
    total: values.length,
    completed: values.filter((task) => task.status === 'completed').length,
    failed: values.filter((task) => task.failed).length,
    at: values.map((task) => task.at || '').sort().at(-1),
  }
})

const showTaskFailures = ref(false)
const taskStatusRef = ref<HTMLDivElement>()
const taskFailuresRef = ref<HTMLDivElement>()
const taskFailuresStyle = ref<Record<string, string>>({})

const updateTaskFailuresStyle = () => {
  if (!taskStatusRef.value) return
  const rect = taskStatusRef.value.getBoundingClientRect()
  const width = Math.min(420, window.innerWidth - 24)
  const top = rect.bottom + 8
  taskFailuresStyle.value = {
    top: `${top}px`,
    left: `${Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))}px`,
    width: `${width}px`,
    maxHeight: `${Math.max(0, Math.min(420, window.innerHeight - top - 12))}px`,
  }
}

const handleTaskFailuresOutside = (event: MouseEvent) => {
  const target = event.target as Node
  if (!taskStatusRef.value?.contains(target) && !taskFailuresRef.value?.contains(target)) {
    showTaskFailures.value = false
  }
}

const handleTaskFailuresKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  showTaskFailures.value = false
  taskStatusRef.value?.querySelector('button')?.focus()
}

const failureScope = ref<FailureScope>('import')
const failureJobIds = ref<string[]>([])
const loadingTaskFailures = ref(false)
const taskFailuresLoadError = ref('')
let taskFailuresRequestId = 0
const unknownFailureReason = '未收到具体失败原因，请查看任务队列记录或服务日志。'

const paperTitle = (paperId: string) =>
  paperStore.papers.find((paper) => paper.id === paperId)?.title
  || (paperStore.currentPaper?.id === paperId ? paperStore.currentPaper.title : '')
  || `论文 ${paperId}`

const mergeImportFailures = (existing: ImportFailure[], incoming: unknown): ImportFailure[] => {
  if (!Array.isArray(incoming)) return existing
  const merged = new Map(existing.map((error) => [JSON.stringify([error.id, error.title, error.message]), error]))
  for (const error of incoming) {
    if (!error || typeof error.message !== 'string') continue
    const failure: ImportFailure = {
      id: typeof error.id === 'string' ? error.id : undefined,
      title: typeof error.title === 'string' ? error.title : undefined,
      message: error.message,
    }
    merged.set(JSON.stringify([failure.id, failure.title, failure.message]), failure)
  }
  return [...merged.values()]
}

const taskFailures = computed<TaskFailure[]>(() => {
  if (failureScope.value === 'paperJobs') {
    return Object.values(paperJobs.value).filter((job) => job.failed).map((job) => ({
      key: `${job.paperId}:${job.jobType}`,
      title: paperTitle(job.paperId),
      stage: taskTypeLabel(job.jobType),
      message: job.error || unknownFailureReason,
    }))
  }
  if (failureScope.value === 'summary') {
    return Object.values(summaryTasks.value).filter((task) => task.failed).map((task) => ({
      key: task.paperId,
      title: paperTitle(task.paperId),
      stage: '论文总结',
      message: task.error || unknownFailureReason,
    }))
  }

  const failures: TaskFailure[] = []
  if (failureScope.value === 'import') {
    for (const jobId of failureJobIds.value) {
      const job = importJobs.value[jobId]
      if (!job) continue
      job.errors.forEach((error, index) => failures.push({
        key: `${jobId}:import:${index}`,
        title: error.title || (error.id ? `论文 ${error.id}` : '导入任务'),
        stage: 'PDF 导入',
        message: error.message || unknownFailureReason,
      }))
      if (job.failed && !job.errors.length) {
        failures.push({ key: jobId, title: '导入任务', stage: 'PDF 导入', message: unknownFailureReason })
      }
    }
  }

  for (const paper of Object.values(importedPaperProcessing.value)) {
    if (!paper.failed || (paper.jobId ? !failureJobIds.value.includes(paper.jobId) : failureScope.value !== 'processing')) continue
    const stages = [
      { stage: 'PDF 解析', status: paper.parseStatus, error: paper.parseError },
      { stage: '向量生成', status: paper.embeddingStatus, error: paper.embeddingError },
    ]
    for (const { stage, status, error } of stages) {
      if (status !== 'failed') continue
      failures.push({
        key: `${paper.paperId}:${stage}`,
        title: paper.title || paperTitle(paper.paperId),
        stage,
        message: error || unknownFailureReason,
      })
    }
  }
  return failures
})

const isImportedPaperInScope = (paper: ImportedPaperProcessing) =>
  paper.jobId ? failureJobIds.value.includes(paper.jobId) : failureScope.value === 'processing'

/** Items of the round behind the clicked chip that finished successfully. */
const roundCompleted = computed(() => {
  if (failureScope.value === 'paperJobs') {
    return Object.values(paperJobs.value).filter((job) => job.status === 'completed').map((job) => ({
      key: `${job.paperId}:${job.jobType}`,
      title: paperTitle(job.paperId),
      stage: taskTypeLabel(job.jobType),
    }))
  }
  if (failureScope.value === 'summary') {
    return Object.values(summaryTasks.value).filter((task) => task.status === 'completed').map((task) => ({
      key: task.paperId,
      title: paperTitle(task.paperId),
      stage: '论文总结',
    }))
  }
  return Object.values(importedPaperProcessing.value)
    .filter((paper) => isImportedPaperInScope(paper) && paper.parseStatus === 'completed' && paper.embeddingStatus === 'completed')
    .map((paper) => ({ key: paper.paperId, title: paper.title || paperTitle(paper.paperId), stage: '解析与向量' }))
})

// Backend queue (persisted tasks) shown in the task panel.
interface QueueTask {
  id: string
  paperId: string
  type: string
  paper?: { id: string; title: string } | null
}

const QUEUE_ACTIVE_LIMIT = 20
const QUEUE_PENDING_LIMIT = 50
const queueActive = ref<QueueTask[]>([])
const queuePending = ref<QueueTask[]>([])
const queueCounts = ref({ active: 0, pending: 0 })
const queueLoading = ref(false)
const queueError = ref('')
let queueRequestId = 0
let queueRefreshTimer: ReturnType<typeof setTimeout> | null = null

const queueTaskTitle = (task: QueueTask) => task.paper?.title || paperTitle(task.paperId)

const loadTaskQueue = async () => {
  const requestId = ++queueRequestId
  queueLoading.value = true
  try {
    const [active, pending, stats] = await Promise.all([
      api.getTasks('active', QUEUE_ACTIVE_LIMIT, 'asc'),
      api.getTasks('pending', QUEUE_PENDING_LIMIT, 'asc'),
      api.getTaskStats(),
    ])
    if (requestId !== queueRequestId) return
    queueActive.value = active.tasks || []
    queuePending.value = pending.tasks || []
    queueCounts.value = { active: stats.active, pending: stats.pending }
    queueError.value = ''
  } catch {
    if (requestId === queueRequestId) queueError.value = '无法加载后台任务队列'
  } finally {
    if (requestId === queueRequestId) queueLoading.value = false
  }
}

// Task status events change the queue; refresh the open panel, coalescing bursts.
const scheduleTaskQueueRefresh = () => {
  if (!showTaskFailures.value) return
  if (queueRefreshTimer) clearTimeout(queueRefreshTimer)
  queueRefreshTimer = setTimeout(() => {
    queueRefreshTimer = null
    void loadTaskQueue()
  }, 500)
}

const openTaskFailures = async (scope: FailureScope, jobIds: string[] = []) => {
  if (showTaskFailures.value) {
    showTaskFailures.value = false
    return
  }
  const requestId = ++taskFailuresRequestId
  if (!props.embedded) isExpanded.value = false
  failureScope.value = scope
  failureJobIds.value = jobIds
  taskFailuresLoadError.value = ''
  showTaskFailures.value = true
  void loadTaskQueue()
  loadingTaskFailures.value = scope === 'import'
  if (scope !== 'import') return

  // Import SSE events only contain the latest five errors. Fetch the complete
  // job so the dropdown also includes errors missed while the tab was suspended.
  try {
    await Promise.all(jobIds.map(async (jobId) => {
      const { job } = await api.getImportJob(jobId)
      const current = importJobs.value[jobId]
      if (!current) return
      importJobs.value = {
        ...importJobs.value,
        [jobId]: { ...current, errors: mergeImportFailures(current.errors, job.errors) },
      }
    }))
  } catch {
    if (requestId === taskFailuresRequestId) {
      taskFailuresLoadError.value = '无法加载完整失败记录，以下显示已收到的失败原因。'
    }
  } finally {
    if (requestId === taskFailuresRequestId) loadingTaskFailures.value = false
  }
}

const openActiveTaskFailures = () => {
  const summary = activeTaskSummary.value
  if (!summary) return
  const jobIds = summary.scope === 'import'
    ? activeImportJobs.value.map((job) => job.jobId)
    : [...activeProcessingJobIds.value]
  void openTaskFailures(summary.scope, jobIds)
}

const dismissImportJobStatus = (jobId?: string) => {
  if (!jobId) return
  showTaskFailures.value = false
  const nextJobs = { ...importJobs.value }
  delete nextJobs[jobId]
  importJobs.value = nextJobs
  importedPaperProcessing.value = Object.fromEntries(
    Object.entries(importedPaperProcessing.value).filter(([, paper]) => paper.jobId !== jobId)
  )
}

const applyImportJobEvent = (event: Event) => {
  const detail = (event as CustomEvent).detail || {}
  const jobId = String(detail.jobId || '')
  if (!jobId) return
  importJobs.value = {
    ...importJobs.value,
    [jobId]: {
      jobId,
      status: String(detail.status || 'running'),
      total: Number(detail.total || 0),
      completed: Number(detail.completed || 0),
      failed: Math.max(Number(detail.failed || 0), detail.status === 'failed' ? 1 : 0),
      errors: mergeImportFailures(importJobs.value[jobId]?.errors || [], detail.errors),
      at: String(detail.at || new Date().toISOString()),
    },
  }
}

const applyImportJobItemCompleted = (event: Event) => {
  const detail = (event as CustomEvent).detail || {}
  const paperId = String(detail.importedPaperId || '')
  if (!paperId || detail.metadataOnly) return
  const jobId = String(detail.jobId || '') || undefined
  const paper = detail.paper || {}
  // The import chip tracks this paper from now on; drop any job events that
  // arrived before the import item event to avoid counting it twice.
  if (Object.values(paperJobs.value).some((job) => job.paperId === paperId)) {
    paperJobs.value = Object.fromEntries(
      Object.entries(paperJobs.value).filter(([, job]) => job.paperId !== paperId)
    )
  }
  importedPaperProcessing.value = {
    ...importedPaperProcessing.value,
    [paperId]: {
      paperId,
      jobId,
      title: typeof paper.title === 'string' ? paper.title : undefined,
      parseStatus: 'queued',
      embeddingStatus: 'queued',
      failed: false,
      at: String(detail.at || new Date().toISOString()),
    },
  }
}

const dismissSummaryStatus = () => {
  showTaskFailures.value = false
  summaryTasks.value = {}
}

const dismissPaperJobsStatus = () => {
  showTaskFailures.value = false
  paperJobs.value = {}
}

const applyPaperStatusEvent = (event: Event) => {
  const detail = (event as CustomEvent).detail || {}
  const paperId = String(detail.paperId || '')
  if (!paperId) return
  scheduleTaskQueueRefresh()

  const status = String(detail.status || '')
  const at = String(detail.at || new Date().toISOString())
  if (detail.jobType === 'summarize') {
    if (status === 'queued' && !activeSummaryTasks.value.length && Object.keys(summaryTasks.value).length) {
      summaryTasks.value = {}
    }
    summaryTasks.value = {
      ...summaryTasks.value,
      [paperId]: {
        paperId,
        status,
        failed: status === 'failed',
        error: status === 'failed' && typeof detail.error === 'string' ? detail.error : undefined,
        at,
      },
    }
  }

  const current = importedPaperProcessing.value[paperId]
  const error = status === 'failed' && typeof detail.error === 'string' ? detail.error : undefined
  if (!current) {
    const jobType = String(detail.jobType || '')
    if (PAPER_JOB_STAGES[jobType] && status) {
      paperJobs.value = applyPaperJobEvent(paperJobs.value, { paperId, jobType, status, error, at })
    }
    return
  }

  const next = { ...current, at }
  if (detail.jobType === 'parse_pdf') {
    next.parseStatus = status
    next.parseError = error
  }
  if (detail.jobType === 'generate_embedding') {
    next.embeddingStatus = status
    next.embeddingError = error
  }
  next.failed = next.parseStatus === 'failed' || next.embeddingStatus === 'failed'
  importedPaperProcessing.value = { ...importedPaperProcessing.value, [paperId]: next }
}

watch(isExpanded, (val) => {
  if (props.embedded) return
  if (val) {
    updateDropdownStyle()
    nextTick(() => document.addEventListener('mousedown', handleClickOutside))
    window.addEventListener('resize', updateDropdownStyle)
  } else {
    document.removeEventListener('mousedown', handleClickOutside)
    window.removeEventListener('resize', updateDropdownStyle)
  }
})

watch(showTaskFailures, (visible) => {
  if (visible) {
    updateTaskFailuresStyle()
    document.addEventListener('mousedown', handleTaskFailuresOutside)
    document.addEventListener('keydown', handleTaskFailuresKeydown, true)
    window.addEventListener('resize', updateTaskFailuresStyle)
    window.addEventListener('scroll', updateTaskFailuresStyle, true)
  } else {
    document.removeEventListener('mousedown', handleTaskFailuresOutside)
    document.removeEventListener('keydown', handleTaskFailuresKeydown, true)
    window.removeEventListener('resize', updateTaskFailuresStyle)
    window.removeEventListener('scroll', updateTaskFailuresStyle, true)
    if (queueRefreshTimer) clearTimeout(queueRefreshTimer)
    queueRefreshTimer = null
  }
})

onMounted(() => {
  window.addEventListener('yarc-open-agent-search-results', applyAgentSearchResults)
  window.addEventListener('yarc-import-job-queued', applyImportJobEvent)
  window.addEventListener('yarc-import-job-started', applyImportJobEvent)
  window.addEventListener('yarc-import-job-progress', applyImportJobEvent)
  window.addEventListener('yarc-import-job-completed', applyImportJobEvent)
  window.addEventListener('yarc-import-job-failed', applyImportJobEvent)
  window.addEventListener('yarc-import-job-item-completed', applyImportJobItemCompleted)
  window.addEventListener('yarc-paper-status', applyPaperStatusEvent)
  void loadIeeeJournals()
  if (props.autofocus) nextTick(() => searchInput.value?.focus())
})

defineExpose({
  /** Focus the field; `text` replaces the query (e.g. typed after "?" in the palette). */
  focus: (text?: string) => {
    if (text !== undefined) query.value = text
    expand(true)
  },
})

onUnmounted(() => {
  if (queueRefreshTimer) clearTimeout(queueRefreshTimer)
  document.removeEventListener('mousedown', handleTaskFailuresOutside)
  document.removeEventListener('keydown', handleTaskFailuresKeydown, true)
  window.removeEventListener('resize', updateTaskFailuresStyle)
  window.removeEventListener('scroll', updateTaskFailuresStyle, true)
  document.removeEventListener('mousedown', handleClickOutside)
  window.removeEventListener('resize', updateDropdownStyle)
  window.removeEventListener('yarc-open-agent-search-results', applyAgentSearchResults)
  window.removeEventListener('yarc-import-job-queued', applyImportJobEvent)
  window.removeEventListener('yarc-import-job-started', applyImportJobEvent)
  window.removeEventListener('yarc-import-job-progress', applyImportJobEvent)
  window.removeEventListener('yarc-import-job-completed', applyImportJobEvent)
  window.removeEventListener('yarc-import-job-failed', applyImportJobEvent)
  window.removeEventListener('yarc-import-job-item-completed', applyImportJobItemCompleted)
  window.removeEventListener('yarc-paper-status', applyPaperStatusEvent)
})
</script>

<template>
  <div ref="containerRef" class="search-container" :class="{ expanded: isExpanded, embedded }">
    <!-- Main Input -->
    <div class="search-main" @click="handleSearchMainClick">
      <div class="search-icon-wrap">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <circle cx="11" cy="11" r="8" />
          <path d="M21 21l-4.35-4.35" />
        </svg>
      </div>
      <input
        ref="searchInput"
        v-model="query"
        @keydown="handleKeydown"
        @focus="expand(false)"
        :placeholder="embedded ? '搜索论文：标题、作者、关键词，Enter 搜索（退格返回文件）' : '搜索论文标题、作者、关键词...（Ctrl+K）'"
        class="search-input"
      />
      <div class="search-actions">
        <!-- With the top bar folded away the chips live in the tab strip. -->
        <Teleport :to="statusTarget || 'body'" :disabled="!statusTarget">
        <div v-if="activeTaskSummary" ref="taskStatusRef" class="import-status active">
          <button
            type="button"
            class="import-status-details"
            :aria-expanded="showTaskFailures"
            aria-controls="task-failures-dropdown"
            :title="`${activeTaskSummary.title}；点击查看任务队列${activeTaskSummary.failed ? '和失败原因' : ''}`"
            @mousedown.stop.prevent
            @click.stop.prevent="openActiveTaskFailures"
          >
            <span class="status-dot spinning"></span>
            <span class="status-text">{{ activeTaskSummary.label }}</span>
            <strong>{{ activeTaskSummary.completed }}/{{ activeTaskSummary.total }}</strong>
            <span v-if="activeTaskSummary.failed" class="status-failed">
              失败 {{ activeTaskSummary.failed }}
            </span>
          </button>
        </div>
        <div v-else-if="latestFinishedImportJob" ref="taskStatusRef" class="import-status done">
          <button
            type="button"
            class="import-status-details"
            :aria-expanded="showTaskFailures"
            aria-controls="task-failures-dropdown"
            :title="latestFinishedFailedCount ? '点击查看任务队列和导入/解析失败原因' : '最近一次 PDF 导入/解析已结束；点击查看任务队列'"
            @mousedown.stop.prevent
            @click.stop.prevent="openTaskFailures('import', [latestFinishedImportJob.jobId])"
          >
            <span class="status-dot"></span>
            <span class="status-text">完成</span>
            <strong>{{ latestFinishedImportJob.completed }}/{{ latestFinishedImportJob.total }}</strong>
            <span v-if="latestFinishedFailedCount" class="status-failed">失败 {{ latestFinishedFailedCount }}</span>
          </button>
          <button
            type="button"
            class="import-status-close"
            title="关闭导入状态"
            aria-label="关闭导入状态"
            @mousedown.stop.prevent
            @click.stop.prevent="dismissImportJobStatus(latestFinishedImportJob.jobId)"
          >×</button>
        </div>
        <div v-else-if="latestFinishedPaperJobs" ref="taskStatusRef" class="import-status done" :class="{ failed: latestFinishedPaperJobs.failed }">
          <button
            type="button"
            class="import-status-details"
            :aria-expanded="showTaskFailures"
            aria-controls="task-failures-dropdown"
            :title="latestFinishedPaperJobs.failed ? '点击查看任务队列和解析/向量失败原因' : '最近的解析/向量任务已全部完成；点击查看任务队列'"
            @mousedown.stop.prevent
            @click.stop.prevent="openTaskFailures('paperJobs')"
          >
            <span class="status-dot"></span>
            <span class="status-text">{{ latestFinishedPaperJobs.failed ? '解析结束' : '解析完成' }}</span>
            <strong>{{ latestFinishedPaperJobs.succeeded }}/{{ latestFinishedPaperJobs.total }}</strong>
            <span v-if="latestFinishedPaperJobs.failed" class="status-failed">失败 {{ latestFinishedPaperJobs.failed }}</span>
          </button>
          <button
            type="button"
            class="import-status-close"
            title="关闭解析状态"
            aria-label="关闭解析状态"
            @mousedown.stop.prevent
            @click.stop.prevent="dismissPaperJobsStatus"
          >×</button>
        </div>
        <div v-else-if="latestFinishedSummary" ref="taskStatusRef" class="import-status done">
          <button
            type="button"
            class="import-status-details"
            :aria-expanded="showTaskFailures"
            aria-controls="task-failures-dropdown"
            :title="latestFinishedSummary.failed ? '点击查看任务队列和论文总结失败原因' : '最近一次论文总结已结束；点击查看任务队列'"
            @mousedown.stop.prevent
            @click.stop.prevent="openTaskFailures('summary')"
          >
            <span class="status-dot"></span>
            <span class="status-text">总结完成</span>
            <strong>{{ latestFinishedSummary.completed }}/{{ latestFinishedSummary.total }}</strong>
            <span v-if="latestFinishedSummary.failed" class="status-failed">失败 {{ latestFinishedSummary.failed }}</span>
          </button>
          <button
            type="button"
            class="import-status-close"
            title="关闭总结状态"
            aria-label="关闭总结状态"
            @mousedown.stop.prevent
            @click.stop.prevent="dismissSummaryStatus"
          >×</button>
        </div>
        </Teleport>
        <button v-if="isExpanded && query" class="clear-btn" @mousedown.prevent="query = ''; results = []; total = 0">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
        <button v-if="query" class="search-btn" @mousedown.stop @click.stop.prevent="search" :disabled="loading || !canSearch">
          <svg v-if="!loading" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" />
          </svg>
          <span v-else class="spinner"></span>
        </button>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="showTaskFailures"
        id="task-failures-dropdown"
        ref="taskFailuresRef"
        class="task-failures-dropdown"
        :style="taskFailuresStyle"
        role="region"
        aria-label="任务队列"
      >
        <div class="task-failures-header">
          <strong>任务队列</strong>
          <div class="task-queue-header-actions">
            <span class="task-queue-counts" role="status">
              {{ queueLoading && !queueActive.length && !queuePending.length ? '加载中…' : `执行中 ${queueCounts.active} · 排队 ${queueCounts.pending}` }}
            </span>
            <button type="button" class="task-failures-close" aria-label="关闭任务队列" @click="showTaskFailures = false">×</button>
          </div>
        </div>
        <div class="task-failures">
          <p v-if="queueError" class="task-failures-notice" role="alert">{{ queueError }}</p>
          <section v-if="taskFailures.length || loadingTaskFailures || taskFailuresLoadError" class="task-queue-section">
            <h5 class="task-queue-heading failed">失败 {{ taskFailures.length }}</h5>
            <p v-if="loadingTaskFailures" class="task-failures-notice" role="status">正在加载完整失败记录...</p>
            <p v-if="taskFailuresLoadError" class="task-failures-notice" role="alert">{{ taskFailuresLoadError }}</p>
            <article v-for="failure in taskFailures" :key="failure.key" class="task-failure">
              <span class="task-failure-stage">{{ failure.stage }}</span>
              <h4>{{ failure.title }}</h4>
              <p class="task-failure-message">{{ failure.message }}</p>
            </article>
          </section>
          <section v-if="queueActive.length" class="task-queue-section">
            <h5 class="task-queue-heading">执行中</h5>
            <ul class="task-queue-list">
              <li v-for="task in queueActive" :key="task.id" class="task-queue-item">
                <span class="task-queue-stage running">{{ taskTypeLabel(task.type) }}</span>
                <span class="task-queue-title" :title="queueTaskTitle(task)">{{ queueTaskTitle(task) }}</span>
              </li>
            </ul>
            <p v-if="queueCounts.active > queueActive.length" class="task-queue-more">另有 {{ queueCounts.active - queueActive.length }} 项正在执行</p>
          </section>
          <section v-if="queuePending.length" class="task-queue-section">
            <h5 class="task-queue-heading">排队中</h5>
            <ol class="task-queue-list">
              <li v-for="task in queuePending" :key="task.id" class="task-queue-item">
                <span class="task-queue-stage">{{ taskTypeLabel(task.type) }}</span>
                <span class="task-queue-title" :title="queueTaskTitle(task)">{{ queueTaskTitle(task) }}</span>
              </li>
            </ol>
            <p v-if="queueCounts.pending > queuePending.length" class="task-queue-more">另有 {{ queueCounts.pending - queuePending.length }} 项排队中</p>
          </section>
          <p
            v-if="!queueLoading && !queueError && !queueActive.length && !queuePending.length"
            class="task-failures-notice"
          >后台没有执行中或排队的任务。</p>
          <section v-if="roundCompleted.length" class="task-queue-section">
            <h5 class="task-queue-heading done">本轮已完成 {{ roundCompleted.length }}</h5>
            <ul class="task-queue-list">
              <li v-for="item in roundCompleted" :key="item.key" class="task-queue-item">
                <span class="task-queue-stage done">{{ item.stage }}</span>
                <span class="task-queue-title" :title="item.title">{{ item.title }}</span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </Teleport>

    <!-- Dropdown — Teleport 到 body 避免被 header 裁剪 -->
    <Teleport to="body" :disabled="embedded">
    <div v-if="resultsOpen" ref="dropdownRef" class="search-dropdown" :class="{ embedded }" :style="dropdownStyle">
      <!-- Source Tabs -->
      <div class="source-tabs desktop-only">
        <button
          v-for="s in sources"
          :key="s.id"
          class="source-tab"
          :class="{ active: filters.source === s.id }"
          @mousedown.prevent="filters.source = s.id as any"
        >
          <span class="source-icon">{{ s.icon }}</span>
          <span>{{ s.label }}</span>
        </button>
      </div>

      <!-- Filters Bar -->
      <div class="filters-bar">
        <!-- 桌面端: pill 按钮 -->
        <div class="filter-pills desktop-only">
          <span class="filter-label">字段</span>
          <button
            v-for="f in fields"
            :key="f.id"
            class="pill"
            :class="{ active: filters.field === f.id }"
            @mousedown.prevent="filters.field = f.id as any"
          >{{ f.label }}</button>
        </div>
        <div v-if="filters.source !== 'ieee'" class="filter-pills desktop-only">
          <span class="filter-label">排序</span>
          <button
            v-for="s in sortOptions"
            :key="s.id"
            class="pill"
            :class="{ active: filters.sortBy === s.id }"
            @mousedown.prevent="filters.sortBy = s.id as any"
          >{{ s.label }}</button>
        </div>
        <!-- 移动端: 下拉选择 -->
        <div class="filter-selects mobile-only">
          <select v-model="filters.source" class="filter-select">
            <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.icon }} {{ s.label }}</option>
          </select>
          <select v-model="filters.field" class="filter-select">
            <option v-for="f in fields" :key="f.id" :value="f.id">{{ f.label }}</option>
          </select>
          <select v-if="filters.source !== 'ieee'" v-model="filters.sortBy" class="filter-select">
            <option v-for="s in sortOptions" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
          <select v-else v-model="filters.ieeeSort" class="filter-select">
            <option value="relevance">相关度</option>
            <option value="newest">最新</option>
          </select>
        </div>
        <div v-if="filters.source !== 'ieee'" class="year-filter">
          <span class="filter-label">年份</span>
          <input v-model.number="filters.yearFrom" type="number" placeholder="起始" class="year-input" />
          <span class="year-sep">—</span>
          <input v-model.number="filters.yearTo" type="number" placeholder="结束" class="year-input" />
        </div>
        <template v-if="filters.source === 'ieee'">
          <select v-model="filters.journalId" class="filter-select" title="IEEE 搜索范围">
            <option value="">全 IEEE</option>
            <option v-for="journal in ieeeJournals" :key="journal.id" :value="journal.id">{{ journal.displayName }}</option>
          </select>
          <div class="filter-pills desktop-only">
            <span class="filter-label">IEEE 排序</span>
            <button class="pill" :class="{ active: filters.ieeeSort === 'relevance' }" @mousedown.prevent="filters.ieeeSort = 'relevance'">相关度</button>
            <button class="pill" :class="{ active: filters.ieeeSort === 'newest' }" @mousedown.prevent="filters.ieeeSort = 'newest'">最新</button>
          </div>
          <span v-if="ieeeJournalsError" class="filter-error">{{ ieeeJournalsError }}</span>
        </template>
      </div>

      <!-- Results -->
      <div v-if="results.length > 0" class="results-container">
        <div class="results-header">
          <span class="results-info">找到 <strong>{{ total }}</strong> 篇论文</span>
          <div v-if="hasSavableResults" class="results-actions">
            <button class="text-btn" @mousedown.prevent="selectAll">
              {{ allSavableSelected ? '取消全选' : '全选' }}
            </button>
            <button class="primary-btn" @mousedown.prevent="saveSelected" :disabled="selectedPapers.size === 0">
              保存选中 ({{ selectedPapers.size }})
            </button>
            <button class="primary-btn" @mousedown.prevent="importSelectedPdfs" :disabled="selectedPapers.size === 0">
              导入PDF
            </button>
          </div>
        </div>

        <div class="results-list">
          <div v-for="paper in sortedResults" :key="paper.id" class="result-card" :class="{ selected: selectedPapers.has(paper.id) }">
            <div v-if="paper.source !== 'local'" class="card-check">
              <Checkbox :modelValue="selectedPapers.has(paper.id)" @update:modelValue="toggleSelectPaper(paper.id)" />
            </div>
            <div class="card-body">
              <h4 class="card-title" @mousedown.prevent="$emit('select', paper)">{{ paper.title }}</h4>
              <div class="card-meta">
                <span v-if="paper.authors?.length" class="meta-item">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                  {{ paper.authors.slice(0, 2).join(', ') }}{{ paper.authors.length > 2 ? ' 等' : '' }}
                </span>
                <span v-if="paper.year" class="meta-item">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                  {{ paper.year }}
                </span>
                <span v-if="paper.journal || paper.venue" class="meta-item venue">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                  {{ paper.journal || paper.venue }}
                </span>
                <span v-if="paper.isEarlyAccess" class="meta-item early-access">Early Access</span>
              </div>
              <div v-if="paper.abstract" class="card-abstract-wrap">
                <p class="card-abstract" :class="{ expanded: isAbstractExpanded(paper.id) }">{{ cleanAbstract(paper.abstract) }}</p>
                <button class="abstract-toggle" @mousedown.stop @click.stop="toggleAbstract($event, paper.id)">
                  {{ isAbstractExpanded(paper.id) ? '收起' : '展开' }}
                </button>
              </div>
              <div class="card-actions">
                <button v-if="paper.source !== 'local'" class="action-chip save" @mousedown.prevent="saveSingle(paper)">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
                  保存
                </button>
                <a v-if="paper.url" :href="paper.url" target="_blank" class="action-chip">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                  原文
                </a>
                <button v-if="paper.source !== 'local'" class="action-chip save" @mousedown.prevent="importSinglePdf(paper)">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12"/><polyline points="7 10 12 15 17 10"/><path d="M5 21h14"/></svg>
                  入库PDF
                </button>
                <button v-if="temporaryPdfSource(paper)" class="action-chip pdf" @mousedown.prevent="readPdf(paper)">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4v14a4 4 0 0 0-4-4H2"/><path d="M21 18a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1h-5a4 4 0 0 0-4 4v14a4 4 0 0 1 4-4h5"/></svg>
                  阅读 PDF
                </button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="totalPages > 1" class="pagination">
          <button class="page-btn" @mousedown.prevent="prevPage" :disabled="page === 1">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <span class="page-info">{{ page }} / {{ totalPages }}</span>
          <button class="page-btn" @mousedown.prevent="nextPage" :disabled="page >= totalPages">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
      </div>

      <div v-if="!query && !loading && results.length === 0" class="empty-state">
        <p>输入关键词后按 Enter 搜索</p>
      </div>

      <div v-else-if="query && !loading && results.length === 0" class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.4"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
        <p>{{ searchError ? '搜索失败' : '未找到相关论文' }}</p>
        <span>{{ searchError || '尝试不同的关键词或调整筛选条件' }}</span>
      </div>

      <div v-else-if="loading && results.length === 0" class="loading-state">
        <div class="loading-spinner"></div>
        <p>正在搜索...</p>
      </div>
    </div>
    </Teleport>
  </div>
</template>

<style scoped>

/* ── Toggle ──────────────────────────────────────────────────────────────── */
.desktop-only { display: flex; }
.mobile-only { display: none; }

@media (max-width: 768px) {
  .desktop-only { display: none !important; }
  .mobile-only { display: flex !important; }
}

.filter-selects {
  gap: 6px;
  padding: 0 2px;
}

.filter-select {
  flex: 1;
  min-width: 0;
  padding: 6px 28px 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg);
  color: var(--color-text);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg width='10' height='6' viewBox='0 0 10 6' fill='none' xmlns='http://www.w3.org/2000/svg'%3E%3Cpath d='M1 1L5 5L9 1' stroke='%239ca3af' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  transition: border-color 0.15s;
}

.filter-select:focus {
  outline: none;
  border-color: var(--color-primary);
}

.filter-select:active {
  background-color: var(--color-bg-muted);
}

/* ── Container ───────────────────────────────────────────────────────────── */

.search-container {
  position: relative;
  width: 85%;
  min-width: 0;
}

.import-status {
  display: flex;
  align-items: center;
  gap: 5px;
  max-width: 170px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  font-size: 11px;
  white-space: nowrap;
  flex-shrink: 0;
}

.import-status.active {
  border-color: rgba(37, 99, 235, 0.25);
}

.import-status.done {
  border-color: rgba(34, 197, 94, 0.25);
}

.import-status.done.failed {
  border-color: rgba(220, 38, 38, 0.3);
}

.import-status.done.failed .status-dot {
  background: #dc2626;
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #22c55e;
}

.status-dot.spinning {
  background: #2563eb;
  animation: pulse-dot 1s ease-in-out infinite;
}

.status-failed {
  color: #dc2626;
}

.import-status-details {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.import-status-details:disabled {
  cursor: default;
}

.import-status-details:not(:disabled):hover .status-failed {
  text-decoration: underline;
}

.import-status-details:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
  border-radius: 4px;
}

.task-failures-dropdown {
  position: fixed;
  z-index: 1000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-card);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.15);
}

.task-failures-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 10px 12px;
  border-bottom: 1px solid var(--color-border);
  color: var(--color-text);
  font-size: 13px;
}

.task-failures-close {
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--color-text-muted);
  font-size: 18px;
  cursor: pointer;
}

.task-failures-close:hover {
  background: var(--color-bg-muted);
  color: var(--color-text);
}

.task-failures {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.task-failures-notice,
.task-failure {
  padding: 12px;
}

.task-failure + .task-failure {
  border-top: 1px solid var(--color-border);
}

.task-failure-stage {
  color: #dc2626;
  font-size: 12px;
  font-weight: 600;
}

.task-failure h4 {
  margin: 6px 0;
  color: var(--color-text);
  font-size: 14px;
  overflow-wrap: anywhere;
}

.task-failure-message,
.task-failures-notice {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.task-queue-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.task-queue-counts {
  color: var(--color-text-muted);
  font-size: 12px;
}

.task-queue-section {
  padding: 10px 12px;
}

.task-queue-section + .task-queue-section,
.task-failures-notice + .task-queue-section,
.task-queue-section + .task-failures-notice {
  border-top: 1px solid var(--color-border);
}

.task-queue-section .task-failure,
.task-queue-section .task-failures-notice {
  padding: 8px 0;
}

.task-queue-heading {
  margin: 0 0 4px;
  color: var(--color-text-muted);
  font-size: 12px;
  font-weight: 600;
}

.task-queue-heading.failed {
  color: #dc2626;
}

.task-queue-heading.done {
  color: #16a34a;
}

.task-queue-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.task-queue-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 3px 0;
  font-size: 13px;
}

.task-queue-stage {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  font-size: 11px;
}

.task-queue-stage.running {
  background: rgba(37, 99, 235, 0.12);
  color: #2563eb;
}

.task-queue-stage.done {
  background: rgba(34, 197, 94, 0.12);
  color: #16a34a;
}

.task-queue-title {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-queue-more {
  margin: 4px 0 0;
  color: var(--color-text-muted);
  font-size: 12px;
}

.import-status-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  margin-left: 1px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--color-text-muted);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.import-status-close:hover {
  background: rgba(15, 23, 42, 0.08);
  color: var(--color-text);
}

@keyframes pulse-dot {
  0%, 100% { opacity: 0.35; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1); }
}

/* Main Input */
.search-main {
  display: flex;
  align-items: center;
  background: var(--color-bg);
  border: 1.5px solid var(--color-border);
  border-radius: 10px;
  transition: all 0.2s ease;
  overflow: hidden;
}

.search-main:hover {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

.search-container.expanded .search-main {
  border-color: var(--color-primary);
  border-radius: 10px 10px 0 0;
  box-shadow: 0 0 0 3px var(--color-primary-soft);
}

.search-icon-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 4px 0 14px;
  color: var(--color-text-muted);
}

.search-container.expanded .search-icon-wrap {
  color: var(--color-primary);
}

.search-input {
  flex: 1;
  padding: 8px 8px;
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-text);
  font-size: 14px;
  font-family: inherit;
  min-width: 0;
}

.search-input::placeholder {
  color: var(--color-text-muted);
}

.search-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 6px;
}

.clear-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  background: var(--color-bg-muted);
  color: var(--color-text-muted);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.clear-btn:hover {
  background: var(--color-border);
  color: var(--color-text);
}

.search-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  background: var(--color-primary);
  color: white;
  border-radius: 7px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.search-btn:hover:not(:disabled) {
  background: var(--color-primary-hover);
  transform: scale(1.05);
}

.search-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255,255,255,0.3);
  border-top-color: white;
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin { to { transform: rotate(360deg); } }

/* Dropdown */
.search-dropdown {
  background: var(--color-bg-card);
  border: 1.5px solid var(--color-primary);
  border-top: none;
  border-radius: 0 0 10px 10px;
  box-shadow: 0 12px 40px rgba(0,0,0,0.15);
  z-index: 1000;
  animation: dropdownIn 0.2s ease;
  max-height: calc(100vh - 100px);
  overflow-y: auto;
  overflow-x: hidden;
  scroll-padding-bottom: var(--list-scroll-bottom-gap, 84px);
}

/* Embedded in the quick-open palette: a plain field over inline results. */
.search-container.embedded { width: 100%; }
.search-container.embedded .search-main,
.search-container.embedded.expanded .search-main,
.search-container.embedded .search-main:hover {
  min-height: 46px;
  border: none;
  border-bottom: 1px solid var(--color-border);
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.search-container.embedded .search-icon-wrap { padding: 0 2px 0 16px; color: var(--color-text-muted); }
.search-container.embedded .search-icon-wrap svg { width: 15px; height: 15px; }
.search-container.embedded .search-input { font-size: 14px; }
.search-dropdown.embedded {
  border: none;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  animation: none;
  max-height: none;
  overflow: visible;
}
/* Status chips shown in the tab strip. */
.strip-task-status .import-status { padding: 2px 8px; font-size: 11px; }

@keyframes dropdownIn {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: translateY(0); }
}

/* Source Tabs */
.source-tabs {
  display: flex;
  gap: 4px;
  padding: 10px 12px;
  background: var(--color-bg-muted);
  border-bottom: 1px solid var(--color-border);
}

.source-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.source-tab:hover {
  background: var(--color-bg-card);
  color: var(--color-text);
}

.source-tab.active {
  background: var(--color-bg-card);
  border-color: var(--color-primary);
  color: var(--color-primary);
  box-shadow: 0 1px 3px rgba(0,0,0,0.08);
}

.source-icon {
  font-size: 14px;
}

/* Filters Bar */
.filters-bar {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--color-border);
  flex-wrap: wrap;
}

.filter-pills {
  display: flex;
  align-items: center;
  gap: 4px;
}

.filter-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin-right: 4px;
}

.pill {
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-text-secondary);
  border-radius: 20px;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.pill:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.filter-error {
  color: #dc2626;
  font-size: 11px;
}

.pill.active {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: white;
}

.year-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.year-input {
  width: 65px;
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-text);
  font-size: 12px;
  font-family: inherit;
  text-align: center;
}

.year-input:focus {
  outline: none;
  border-color: var(--color-primary);
}

.year-sep {
  color: var(--color-text-muted);
  font-size: 12px;
}

/* Results */
.results-container {
  max-height: min(640px, calc(100vh - 260px));
  overflow-y: auto;
  scroll-padding-bottom: var(--list-scroll-bottom-gap, 84px);
}

.results-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
  background: var(--color-bg-muted);
  border-bottom: 1px solid var(--color-border);
  position: sticky;
  top: 0;
  z-index: 10;
}

.results-info {
  font-size: 12px;
  color: var(--color-text-muted);
}

.results-info strong {
  color: var(--color-primary);
  font-weight: 600;
}

.results-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.text-btn {
  padding: 5px 10px;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border-radius: 5px;
}

.text-btn:hover {
  background: var(--color-primary-soft);
}

.primary-btn {
  padding: 5px 12px;
  border: none;
  background: var(--color-primary);
  color: white;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.primary-btn:hover:not(:disabled) {
  background: var(--color-primary-hover);
}

.primary-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Result Cards */
.results-list {
  padding: 6px 6px calc(6px + var(--list-scroll-bottom-gap, 84px));
}

.result-card {
  display: flex;
  gap: 10px;
  padding: 12px;
  border-radius: 8px;
  transition: all 0.15s ease;
  margin-bottom: 4px;
}

.result-card:hover {
  background: var(--color-bg-muted);
}

.result-card.selected {
  background: var(--color-primary-soft);
}

.card-check {
  padding-top: 2px;
}

.card-check input {
  width: 16px;
  height: 16px;
  cursor: pointer;
  accent-color: var(--color-primary);
}

.card-body {
  flex: 1;
  min-width: 0;
}

.card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text);
  margin: 0 0 6px;
  cursor: pointer;
  line-height: 1.4;
}

.card-title:hover {
  color: var(--color-primary);
}

.card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 6px;
}

.meta-item {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--color-text-muted);
}

.meta-item.venue {
  color: var(--color-text-secondary);
  font-weight: 500;
}

.meta-item.early-access {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.12);
  color: #d97706;
  font-weight: 600;
}

.card-abstract-wrap {
  margin: 0 0 8px;
}

.card-abstract {
  font-size: 12px;
  color: var(--color-text-secondary);
  line-height: 1.5;
  margin: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.card-abstract.expanded {
  display: block;
  overflow: visible;
}

.abstract-toggle {
  margin-top: 4px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.abstract-toggle:hover {
  text-decoration: underline;
}

.card-actions {
  display: flex;
  gap: 6px;
}

.action-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-text-secondary);
  border-radius: 6px;
  font-size: 11px;
  cursor: pointer;
  text-decoration: none;
  transition: all 0.15s ease;
}

.action-chip:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
  background: var(--color-primary-soft);
}

.action-chip.save:hover {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: white;
}

.action-chip.pdf {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: white;
}

.action-chip.pdf:hover {
  background: var(--color-primary-hover);
}

/* Pagination */
.pagination {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 12px;
  padding: 12px;
  border-top: 1px solid var(--color-border);
}

.page-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-text-secondary);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.page-btn:hover:not(:disabled) {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.page-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.page-info {
  font-size: 12px;
  color: var(--color-text-muted);
  font-weight: 500;
}

/* Empty & Loading States */
.empty-state,
.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 32px;
  text-align: center;
}

.empty-state p {
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text);
  margin: 0;
}

.empty-state span {
  font-size: 12px;
  color: var(--color-text-muted);
}

.loading-spinner {
  width: 28px;
  height: 28px;
  border: 3px solid var(--color-border);
  border-top-color: var(--color-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

.loading-state p {
  font-size: 13px;
  color: var(--color-text-muted);
  margin: 0;
}

/* ── Mobile ──────────────────────────────────────────────────────────────── */

@media (max-width: 768px) {
  .search-container { flex: 1; min-width: 0; }

  /* 源标签: 紧凑横排, 可滚动 */
  .source-tabs { padding: 6px 8px; gap: 3px; overflow-x: auto; flex-wrap: nowrap; -webkit-overflow-scrolling: touch; }
  .source-tab { padding: 5px 8px; font-size: 12px; white-space: nowrap; flex-shrink: 0; }

  /* 筛选栏 */
  .filters-bar { flex-direction: column; gap: 8px; padding: 8px 10px; }
  .filter-pills { flex-wrap: wrap; gap: 3px; }
  .pill { padding: 3px 7px; font-size: 11px; }
  .filter-selects { flex-wrap: wrap; gap: 6px; }
  .filter-select { min-width: calc(50% - 3px); flex: unset; }
  .year-filter { gap: 4px; width: 100%; }
  .year-input { flex: 1; min-width: 0; padding: 6px 8px; font-size: 12px; border-radius: 8px; }

  /* 结果卡片: 纵向紧凑 */
  .result-card { padding: 8px; gap: 6px; }
  .card-title { font-size: 13px; line-height: 1.35; }
  .card-meta { font-size: 11px; }
  .card-actions { flex-wrap: wrap; gap: 4px; }
  .card-actions .text-btn { font-size: 11px; padding: 3px 6px; }

  /* 操作栏 */
  .results-header { padding: 6px 8px; flex-wrap: wrap; gap: 6px; }
  .results-actions { gap: 6px; }
  .action-bar { padding: 6px 8px; gap: 6px; }
  .action-bar .primary-btn { font-size: 12px; padding: 6px 10px; }

  /* 分页 */
  .pagination { padding: 6px 8px; gap: 8px; font-size: 12px; }
}

@media (max-width: 480px) {
  .search-icon-wrap { padding: 0 2px 0 10px; }
  .search-input { font-size: 13px; padding: 6px; }
}
</style>
