import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useApi } from '@/composables/useApi'

export interface Paper {
  id: string
  title: string
  abstract: string | null
  authors: string[]
  year: number | null
  doi: string | null
  arxivId: string | null
  url: string | null
  filePath: string | null
  fileSize: number | null
  categoryId: string | null
  parseStatus: string
  embeddingStatus: string
  embeddingProgress: number
  summaryStatus: string
  summary: string | null
  tags: string[]
  /** Raw paper metadata; `jobError` holds the last failed parse reason. */
  metadata?: Record<string, unknown> | null
  journal?: string
  venue?: string
  rankings?: { ccf: string | null; sci: string | null }
  createdAt: string
  updatedAt: string
  // Search result fields
  citationCount?: number
  referenceCount?: number
  publicationDate?: string
  publicationTypes?: string[]
  fieldsOfStudy?: string[]
  openAccessPdf?: { url: string; status: string } | null
  tldr?: { text: string } | null
  articleNumber?: string
  publicationNumber?: string
  contentType?: string
}

export const usePaperStore = defineStore('paper', () => {
  const api = useApi()

  const papers = ref<Paper[]>([])
  const currentPaper = ref<Paper | null>(null)
  const currentPage = ref(1)
  const totalPages = ref(0)
  const scale = ref(1.0)
  const loading = ref(false)
  const total = ref(0)

  // SSE connection for real-time updates
  let evtSource: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pageSuspended = false
  let sseEnabled = false

  // Text selection context
  const selection = ref<{
    text: string
    pageNumber: number
    position: { x: number; y: number }
  } | null>(null)

  const paperRequests = new Map<string, Promise<void>>()
  let activePaperRequestKey = ''
  const fetchPapers = (params?: { category?: string; q?: string; field?: string; page?: number; limit?: number }): Promise<void> => {
    const key = JSON.stringify(params || {})
    activePaperRequestKey = key
    loading.value = true
    const pending = paperRequests.get(key)
    if (pending) return pending
    const request = api.getPapers(params).then(res => {
      if (key !== activePaperRequestKey) return
      papers.value = res.papers
      total.value = res.total
    }).finally(() => {
      paperRequests.delete(key)
      if (key === activePaperRequestKey) loading.value = false
    })
    paperRequests.set(key, request)
    return request
  }

  const fetchPaper = async (id: string) => {
    loading.value = true
    try {
      const res = await api.getPaper(id)
      currentPaper.value = res.paper
    } finally {
      loading.value = false
    }
  }

  const deletePaper = async (id: string) => {
    await api.deletePaper(id)
    papers.value = papers.value.filter((p) => p.id !== id)
    if (currentPaper.value?.id === id) {
      currentPaper.value = null
    }
  }

  const openSSE = () => {
    if (!sseEnabled || evtSource || pageSuspended) return
    const source = new EventSource('/api/events?paperReader=1')
    evtSource = source
    source.onmessage = (e) => {
      if (evtSource !== source) return
      try {
        const evt = JSON.parse(e.data)
        window.dispatchEvent(new CustomEvent('yarc-sse-event', { detail: evt }))
        if (evt.type) window.dispatchEvent(new CustomEvent(`yarc-${evt.type}`, { detail: evt }))
        // Search results are rendered with the originating tool call in the chat;
        // the SSE event only carries the library-wide realtime notification.
        if (evt.type === 'paper-status' && evt.paperId) {
          refreshPaperStatus(evt.paperId)
        }
        // PapersPage coalesces library/category notifications into one refresh.
        // Fetching here as well would download and replace the same list twice.
      } catch { /* ignore parse errors */ }
    }
    source.onerror = () => {
      if (evtSource !== source) return
      source.close()
      evtSource = null
      // Reconnect after 3s, unless the document has left the page.
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { reconnectTimer = null; openSSE() }, 3000)
    }
  }

  const closeSSE = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    evtSource?.close()
    evtSource = null
  }
  const connectSSE = () => { sseEnabled = true; openSSE() }
  const disconnectSSE = () => { sseEnabled = false; closeSSE() }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { pageSuspended = true; closeSSE() })
    window.addEventListener('pageshow', () => { pageSuspended = false; openSSE() })
  }

  /** Fetch fresh status for one paper and update local state */
  const refreshPaperStatus = async (paperId: string) => {
    try {
      const res = await api.getPaper(paperId)
      const updated = res.paper as Paper
      const idx = papers.value.findIndex(p => p.id === paperId)
      if (idx >= 0) {
        papers.value[idx] = { ...papers.value[idx], ...updated }
      }
      if (currentPaper.value?.id === paperId) {
        currentPaper.value = { ...currentPaper.value, ...updated }
      }
    } catch { /* ignore */ }
  }

  return {
    papers,
    currentPaper,
    currentPage,
    totalPages,
    scale,
    loading,
    total,
    selection,
    fetchPapers,
    fetchPaper,
    deletePaper,
    connectSSE,
    disconnectSSE,
  }
})
