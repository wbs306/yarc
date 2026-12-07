import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { DEFAULT_CHAT_FORMS, parseChatForm, type ChatForm } from '@/lib/chat-form'
import { setLayoutAnimationsEnabled } from '@/lib/view-transition'

// Lightweight client-only preferences shared across components (search box, settings).
// Persisted to localStorage; reactive so changing a default in Settings updates the
// already-mounted search bar live.
export type SearchSource = 'local' | 'ieee' | 'semantic_scholar'
export type MarkdownSplitEditorPosition = 'left' | 'right'
export type LatexSplitEditorPosition = 'left' | 'right'

/** Largest zoom the LaTeX PDF preview picks automatically (1 = 1 CSS px per PDF pt). */
export const DEFAULT_LATEX_PDF_MAX_AUTO_ZOOM = 1.5
export const LATEX_PDF_MAX_AUTO_ZOOM_OPTIONS = [1.25, 1.5, 1.75, 2, 0] as const

const readLatexPdfMaxAutoZoom = () => {
  const raw = localStorage.getItem('yarc_latex_pdf_max_auto_zoom')
  if (raw === null) return DEFAULT_LATEX_PDF_MAX_AUTO_ZOOM
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_LATEX_PDF_MAX_AUTO_ZOOM
}

export const usePrefsStore = defineStore('prefs', () => {
  const searchSource = ref<SearchSource>(
    (localStorage.getItem('yarc_search_source') as SearchSource) || 'semantic_scholar'
  )
  const searchPageSize = ref<number>(Number(localStorage.getItem('yarc_search_page_size')) || 20)
  const workspaceAutoSaveOnSwitch = ref<boolean>(localStorage.getItem('yarc_workspace_auto_save_on_switch') === 'true')
  const markdownSplitEditorPosition = ref<MarkdownSplitEditorPosition>(
    localStorage.getItem('yarc_markdown_split_editor_position') === 'right' ? 'right' : 'left'
  )
  const latexSplitEditorPosition = ref<LatexSplitEditorPosition>(
    localStorage.getItem('yarc_latex_split_editor_position') === 'right' ? 'right' : 'left'
  )
  /** 0 = plain fit-width (no cap). */
  const latexPdfMaxAutoZoom = ref<number>(readLatexPdfMaxAutoZoom())
  // Chat form per context; see lib/chat-form.ts.
  const chatFormDefault = ref<ChatForm>(parseChatForm(localStorage.getItem('yarc_chat_form_default'), DEFAULT_CHAT_FORMS.default))
  const chatFormWriting = ref<ChatForm>(parseChatForm(localStorage.getItem('yarc_chat_form_writing'), DEFAULT_CHAT_FORMS.writing))
  const chatLeftDockEnabled = ref<boolean>(localStorage.getItem('yarc_chat_left_dock') === 'true')
  /** Animate panel / layout switches (View Transitions). */
  const layoutAnimations = ref<boolean>(localStorage.getItem('yarc_layout_animations') !== 'false')
  /** Desktop: fold the top bar into the rail and the tab strip. */
  const headerMerged = ref<boolean>(localStorage.getItem('yarc_header_merged') !== 'false')

  watch(searchSource, (v) => localStorage.setItem('yarc_search_source', v))
  watch(searchPageSize, (v) => localStorage.setItem('yarc_search_page_size', String(v)))
  watch(workspaceAutoSaveOnSwitch, (v) => localStorage.setItem('yarc_workspace_auto_save_on_switch', String(v)))
  watch(markdownSplitEditorPosition, (v) => localStorage.setItem('yarc_markdown_split_editor_position', v))
  watch(latexSplitEditorPosition, (v) => localStorage.setItem('yarc_latex_split_editor_position', v))
  watch(latexPdfMaxAutoZoom, (v) => localStorage.setItem('yarc_latex_pdf_max_auto_zoom', String(v)))
  watch(chatFormDefault, (v) => localStorage.setItem('yarc_chat_form_default', v))
  watch(chatFormWriting, (v) => localStorage.setItem('yarc_chat_form_writing', v))
  watch(chatLeftDockEnabled, (v) => localStorage.setItem('yarc_chat_left_dock', String(v)))
  watch(layoutAnimations, (v) => {
    localStorage.setItem('yarc_layout_animations', String(v))
    setLayoutAnimationsEnabled(v)
  }, { immediate: true })
  watch(headerMerged, (v) => localStorage.setItem('yarc_header_merged', String(v)))

  return {
    searchSource,
    searchPageSize,
    workspaceAutoSaveOnSwitch,
    markdownSplitEditorPosition,
    latexSplitEditorPosition,
    latexPdfMaxAutoZoom,
    chatFormDefault,
    chatFormWriting,
    chatLeftDockEnabled,
    layoutAnimations,
    headerMerged,
  }
})
