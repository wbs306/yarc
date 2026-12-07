<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import 'katex/dist/katex.min.css'
import { EditorState, EditorSelection, Compartment, StateEffect, StateField, type Extension } from '@codemirror/state'
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, showPanel, type ViewUpdate,
} from '@codemirror/view'
import type * as Y from 'yjs'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  search, searchKeymap, openSearchPanel, closeSearchPanel, searchPanelOpen, highlightSelectionMatches,
  findNext, findPrevious, replaceNext, replaceAll,
  getSearchQuery, setSearchQuery, SearchQuery,
} from '@codemirror/search'
import type { Panel } from '@codemirror/view'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, LanguageDescription, StreamLanguage } from '@codemirror/language'
import { editorThemeExtension } from '@/lib/editor-highlight'
import { minimalTextChange, nonHistoryAnnotations, yTextSync } from '@/lib/editor-ysync'
import { editorDocumentCache } from '@/lib/editor-state-cache'
import { documentSymbols, outlineSections, type DocumentSymbol, type DocumentSymbolKind, type OutlineSection } from '@/lib/editor-outline'
import { resolveGotoLine } from '@/lib/editor-goto-line'
import { useThemeStore } from '@/stores/theme'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { xml } from '@codemirror/lang-xml'
import { yaml } from '@codemirror/lang-yaml'
import { sql } from '@codemirror/lang-sql'
import { vue } from '@codemirror/lang-vue'
import { pairedStrongRule } from '@/lib/markdown-strong'
import { markdownLivePreview } from '@/lib/markdown-live-preview'
import { latexKeymap } from '@/lib/latex-keymap'
import { editorDiagnosticLines, editorDiagnostics, setEditorDiagnostics, type EditorDiagnosticSet } from '@/lib/editor-diagnostics'
import { deleteEditorPair, insertEditorPair } from '@/lib/editor-pairs'
import { blockLatexMathPreview, focusLatexMathPreview, hideLatexMathPreview, latexMathPreview, markdownMathPreview } from '@/lib/latex-math-preview'
import {
  LATEX_COMMANDS,
  LATEX_ENVIRONMENTS,
  LATEX_PACKAGES,
  citationCompletionItems,
  filterLatexCompletionItems,
  labelCompletionItems,
  macroCompletionItems,
  withExtraCompletionItems,
  type LatexCompletionItem,
} from '@/lib/latex-completion'
import { parseLatexSource, type LatexFileSymbols } from '@/lib/latex-project-index'
import type { Text } from '@codemirror/state'

const props = withDefaults(defineProps<{
  modelValue: string
  language?: string
  readonly?: boolean
  fontSize?: number
  tabSize?: number
  lineWrap?: boolean
  lineNumbers?: boolean
  /**
   * Wrap at this many characters instead of the pane width (0 = off; only with
   * lineWrap). The text column is centred when the pane is wider, and the root
   * exposes the width it needs as --code-editor-preferred-width.
   */
  maxLineWidth?: number
  markdownLive?: boolean
  collabYText?: Y.Text | null
  /**
   * Identity of the open document. When it changes, the current document's
   * editor state (undo history, selection, folds, scroll) is cached and the new
   * document's cached state is restored instead of remounting the editor.
   */
  docKey?: string
  /**
   * The parent is still loading the document named by docKey. The previous
   * document stays on screen (read-only) until loading finishes, so switching
   * files never flashes an empty or loading placeholder.
   */
  suspended?: boolean
  /** Compiler diagnostics for this document (keyed by build + file); null = none. */
  diagnostics?: EditorDiagnosticSet | null
  /**
   * LaTeX labels, citation keys and macros from the document's other files
   * (the open file itself is read live from the editor).
   */
  latexSymbols?: LatexFileSymbols | null
}>(), {
  language: 'plaintext',
  readonly: false,
  fontSize: 13,
  tabSize: 2,
  lineWrap: true,
  lineNumbers: true,
  maxLineWidth: 0,
  markdownLive: false,
  suspended: false,
  diagnostics: null,
  latexSymbols: null,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  save: []
  /** Ctrl/⌘+Enter in a LaTeX document: the parent recompiles. */
  run: []
  scroll: [line: number]
  cursor: [line: number, column: number]
}>()

// Cursor position and selection size for the status bar. Doc-level counts are
// derived from modelValue by the parent, so only view-local state lives here.
const cursorLine = ref(1)
const cursorColumn = ref(1)
const selectedChars = ref(0)
const selectedWords = ref(0)
const cursorCount = ref(1)

const editorOuter = ref<HTMLDivElement>()
const host = ref<HTMLDivElement>()
const overviewRail = ref<HTMLDivElement>()
const latexCompletionMenu = ref<HTMLDivElement>()
const latexCompletionVisible = ref(false)
const latexCompletionItems = ref<LatexCompletionItem[]>([])
const latexCompletionIndex = ref(0)
const latexCompletionFrom = ref(0)
const latexCompletionTo = ref(0)
const latexCompletionTop = ref(0)
const latexCompletionLeft = ref(0)
const overviewCanvas = ref<HTMLCanvasElement>()
const view = shallowRef<EditorView>()
const overviewThumbStyle = ref<Record<string, string>>({ top: '0px', height: '0px' })
const overviewScrollable = ref(false)
const overviewDragging = ref(false)
const overviewTitle = ref('')

const themeStore = useThemeStore()
const themeConf = new Compartment()
const languageConf = new Compartment()
const editableConf = new Compartment()
const fontConf = new Compartment()
const tabConf = new Compartment()
const wrapConf = new Compartment()
const gutterConf = new Compartment()
const collabConf = new Compartment()
const markdownLiveConf = new Compartment()
const lineWidthConf = new Compartment()
const markdownLiveExtension = () => props.language === 'markdown' && props.markdownLive
  ? [markdownLivePreview, EditorView.theme({ '&': { '--editor-markdown-font-size': `${themeStore.editor.markdownFontSize}px` } })]
  : []

const fontTheme = (size: number) => EditorView.theme({ '&': { fontSize: `${size}px` } })

// .cm-line has 6px + 2px horizontal padding (CodeMirror default).
const LINE_PADDING_PX = 8
const lineWidthLimit = () => (props.lineWrap && props.maxLineWidth > 0 ? props.maxLineWidth : 0)
const lineWidthExtension = (chars: number) => chars > 0
  ? EditorView.theme({
      // Grow up to the limit; the scroller centres gutter + text in wider panes.
      '.cm-scroller': { justifyContent: 'center' },
      '.cm-content': { flexGrow: '1', maxWidth: `calc(${chars}ch + ${LINE_PADDING_PX}px)` },
    })
  : []
const tabExtension = (n: number) => [EditorState.tabSize.of(n), indentUnit.of(' '.repeat(n))]

// Chevron fold markers; CSS shows them on gutter hover (always for folded lines).
const foldMarker = (open: boolean) => {
  const marker = document.createElement('span')
  marker.className = `cmx-fold-marker ${open ? 'is-open' : 'is-folded'}`
  marker.title = open ? '折叠' : '展开'
  marker.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>'
  return marker
}
const gutterExtension = (on: boolean) => (on ? [lineNumbers(), highlightActiveLineGutter(), foldGutter({ markerDOM: foldMarker })] : [])

// Reuse the already-installed language packs to highlight fenced code blocks in markdown.
const mdCodeLanguages = [
  LanguageDescription.of({ name: 'javascript', alias: ['js', 'jsx'], load: async () => javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'typescript', alias: ['ts', 'tsx'], load: async () => javascript({ typescript: true, jsx: true }) }),
  LanguageDescription.of({ name: 'json', load: async () => json() }),
  LanguageDescription.of({ name: 'python', alias: ['py'], load: async () => python() }),
  LanguageDescription.of({ name: 'css', alias: ['scss'], load: async () => css() }),
  LanguageDescription.of({ name: 'html', load: async () => html() }),
  LanguageDescription.of({ name: 'xml', load: async () => xml() }),
  LanguageDescription.of({ name: 'yaml', alias: ['yml'], load: async () => yaml() }),
  LanguageDescription.of({ name: 'sql', load: async () => sql() }),
  LanguageDescription.of({ name: 'vue', load: async () => vue() }),
]

type MarkdownOptions = NonNullable<Parameters<typeof markdown>[0]>
type MarkdownExtension = NonNullable<MarkdownOptions['extensions']>

// CodeMirror's CommonMark delimiter resolution can pair distant `**` markers
// across long CJK passages. Resolve each explicit pair directly so editor
// highlighting follows the same nearest-pair behavior as the preview.
const pairedStrongEditorExtension: MarkdownExtension = {
  parseInline: [{
    name: 'PairedStrong',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 42 || cx.char(pos + 1) !== 42 || cx.char(pos + 2) === 42) return -1

      const match = cx.slice(pos, cx.end).match(pairedStrongRule)
      if (!match) return -1

      const contentFrom = pos + 2
      const contentTo = contentFrom + match[1].length
      const end = pos + match[0].length
      return cx.addElement(cx.elt('StrongEmphasis', pos, end, [
        cx.elt('EmphasisMark', pos, contentFrom),
        ...cx.parser.parseInline(match[1], contentFrom),
        cx.elt('EmphasisMark', contentTo, end),
      ]))
    },
  }],
}

type LatexGroup = 'environment' | 'argument'
type LatexParserState = {
  pending: LatexGroup | null
  groups: LatexGroup[]
  math: boolean
}

// CodeMirror does not ship a first-party LaTeX grammar. This small stream
// tokenizer covers the constructs that are useful while editing .tex files:
// commands, environments, arguments, comments, delimiters, and math tokens.
// It intentionally stays local so syntax highlighting does not add another
// parser dependency to the web bundle.
const LATEX_ARGUMENT_COMMANDS = new Set([
  'documentclass', 'usepackage', 'RequirePackage', 'LoadClass',
  'title', 'author', 'date', 'section', 'subsection', 'subsubsection',
  'paragraph', 'subparagraph', 'chapter', 'part', 'caption',
  'label', 'ref', 'pageref', 'eqref', 'cite', 'parencite', 'textcite', 'autoref',
  'input', 'include', 'includeonly', 'includegraphics',
  'bibliography', 'bibliographystyle', 'href', 'url',
  'textbf', 'textit', 'texttt', 'textrm', 'textsf', 'textsc', 'emph', 'underline',
  'footnote', 'frac', 'sqrt', 'mathbf', 'mathrm', 'mathcal', 'operatorname',
  'newcommand', 'renewcommand', 'providecommand', 'newenvironment', 'renewenvironment', 'def',
])

const latexLanguage = StreamLanguage.define<LatexParserState>({
  name: 'latex',
  languageData: { commentTokens: { line: '%' } },
  startState: () => ({ pending: null, groups: [], math: false }),
  token(stream, state) {
    if (stream.eatSpace()) return null

    // A backslash consumes an escaped percent before this branch sees it, so
    // every remaining percent starts a LaTeX line comment.
    if (stream.peek() === '%') {
      stream.skipToEnd()
      return 'comment'
    }

    if (state.pending) {
      if (stream.eat('{')) {
        const group = state.pending
        state.pending = null
        state.groups.push(group)
        return 'bracket'
      }
      state.pending = null
    }

    const activeGroup = state.groups[state.groups.length - 1]

    if (activeGroup === 'environment') {
      if (stream.eat('}')) {
        state.groups.pop()
        return 'bracket'
      }
      if (stream.match(/^[A-Za-z][A-Za-z0-9*:_-]*/)) return 'typeName'
      stream.next()
      return 'punctuation'
    }

    if (stream.match(/^\$(?:\$)?/)) {
      state.math = !state.math
      return 'operator'
    }

    if (stream.match(/^\\(?:\(|\)|\[|\])/)) {
      const delimiter = stream.current()
      state.math = delimiter.endsWith('(') || delimiter.endsWith('[')
      return 'operator'
    }

    if (stream.match(/^\\[A-Za-z@]+/)) {
      const command = stream.current().slice(1)
      if (command === 'begin' || command === 'end') {
        state.pending = 'environment'
        return 'controlKeyword'
      }
      if (LATEX_ARGUMENT_COMMANDS.has(command)) state.pending = 'argument'
      return 'keyword'
    }

    // Single-character control sequences such as \\%, \\_, and \\{.
    if (stream.match(/^\\./)) return 'operator'

    if (activeGroup === 'argument' && stream.eat('}')) {
      state.groups.pop()
      return 'bracket'
    }
    if (activeGroup === 'argument' && stream.eat('{')) {
      state.groups.push('argument')
      return 'bracket'
    }

    if (stream.match(/^[{}\[\]()]/)) return 'bracket'
    if (stream.match(/^[&_^~#]/)) return 'operator'
    if (stream.match(/^\d+(?:\.\d+)?/)) return 'number'
    if (state.math && stream.match(/^[A-Za-z]+/)) return 'variableName'
    if (state.math && stream.match(/^[+\-*=<>/|!,;:]+/)) return 'operator'

    if (activeGroup === 'argument') {
      stream.match(/^[^\\%{}\[\]$&_^~#]+/)
      return 'string'
    }

    stream.next()
    return null
  },
})

function languageExtension(lang: string) {
  switch (lang) {
    case 'typescript': return javascript({ typescript: true, jsx: true })
    case 'javascript': return javascript({ jsx: true })
    case 'vue': return vue()
    case 'json': return json()
    case 'markdown': return [markdown({
      codeLanguages: mdCodeLanguages,
      extensions: pairedStrongEditorExtension,
    }), markdownMathPreview]
    case 'latex': return [latexLanguage, latexKeymap, latexMathPreview]
    case 'python': return python()
    case 'css':
    case 'scss': return css()
    case 'html': return html()
    case 'xml': return xml()
    case 'yaml': return yaml()
    case 'sql': return sql()
    default: return []
  }
}

// Layout is independent of the selected color theme.
const baseTheme = EditorView.theme({
  '&': { height: '100%' },
  '.cm-scroller': {
    fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    lineHeight: '1.65',
  },
  '.cm-content': { padding: '14px 0 var(--editor-scroll-bottom-gap, min(42vh, 360px))' },
})

function isDark() {
  return document.documentElement.getAttribute('data-theme') === 'dark'
}

// Undo history stays in CodeMirror (and therefore in the cached EditorState);
// the binding keeps remote LiveFile edits out of it.
function collabExtension() {
  return props.collabYText ? yTextSync(props.collabYText) : []
}

const editableExtension = () => [
  EditorView.editable.of(!props.readonly),
  // While suspended the old document is still shown; block edits to it.
  EditorState.readOnly.of(props.readonly || props.suspended),
]

// ── Go to symbol (Ctrl+Shift+O) ──
// A filterable list of the document's sections, floats and labels, opened at
// the symbol that contains the cursor.
const SYMBOL_KIND_LABEL: Record<DocumentSymbolKind, string> = {
  section: '章节', label: '标签', figure: '图', table: '表', caption: '标题',
}
const symbolPickerOpen = ref(false)
const symbolQuery = ref('')
const symbolIndex = ref(0)
const symbolItems = shallowRef<DocumentSymbol[]>([])
const symbolInput = ref<HTMLInputElement>()
const symbolList = ref<HTMLDivElement>()
const filteredSymbols = computed(() => {
  const query = symbolQuery.value.trim().toLowerCase()
  if (!query) return symbolItems.value
  return symbolItems.value.filter((item) => item.title.toLowerCase().includes(query) || SYMBOL_KIND_LABEL[item.kind] === query)
})
watch(symbolQuery, () => { symbolIndex.value = 0 })
watch(symbolIndex, () => {
  void nextTick(() => symbolList.value?.querySelector('.symbol-picker-item.active')?.scrollIntoView({ block: 'nearest' }))
})

function openSymbolPicker() {
  const editor = view.value
  if (!editor || (props.language !== 'latex' && props.language !== 'markdown')) return false
  const items = documentSymbols(editor.state.doc.iterLines(), props.language)
  const cursorLine = editor.state.doc.lineAt(editor.state.selection.main.head).number
  symbolItems.value = items
  symbolQuery.value = ''
  let current = 0
  items.forEach((item, index) => { if (item.line <= cursorLine) current = index })
  symbolIndex.value = current
  symbolPickerOpen.value = true
  hideLatexCompletion()
  void nextTick(() => symbolInput.value?.focus())
  return true
}

function closeSymbolPicker(refocus = true) {
  if (!symbolPickerOpen.value) return
  symbolPickerOpen.value = false
  if (refocus) view.value?.focus()
}

function jumpToSymbol(symbol: DocumentSymbol | undefined) {
  const editor = view.value
  if (!editor || !symbol) return
  const line = editor.state.doc.line(Math.min(symbol.line, editor.state.doc.lines))
  editor.dispatch({
    selection: EditorSelection.cursor(line.from),
    effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 48 }),
  })
  closeSymbolPicker()
}

function handleSymbolKeydown(event: KeyboardEvent) {
  const count = filteredSymbols.value.length
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (count) symbolIndex.value = (symbolIndex.value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count
  } else if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault()
    jumpToSymbol(filteredSymbols.value[symbolIndex.value])
  } else if (event.key === 'Escape') {
    event.preventDefault()
    closeSymbolPicker()
  }
}

// ── Lightweight LaTeX completion ─────────────────────────────────────────────
// Keep this local instead of adding a second language package: CodeMirror does
// not ship a stable LaTeX grammar, while command/environment completion can be
// provided reliably from the current document and does not require a parser.
type LatexCompletionContext = {
  items: LatexCompletionItem[]
  from: number
  to: number
}

const latexKindLabel = (kind: LatexCompletionItem['kind']) => {
  switch (kind) {
    case 'command': return '命令'
    case 'environment': return '环境'
    case 'package': return '宏包'
    case 'reference': return '标签'
    case 'citation': return '文献'
  }
}

// The open file is parsed live; the parent supplies the other files of the
// same document. While typing, a parse up to 1.5 s old is reused (labels and
// macros rarely change mid-command; a large file takes a few ms to scan).
let currentFileSymbols: { doc: Text; time: number; symbols: LatexFileSymbols } | null = null
const currentLatexSymbols = (editor: EditorView) => {
  const doc = editor.state.doc
  const now = performance.now()
  if (!currentFileSymbols || (currentFileSymbols.doc !== doc && now - currentFileSymbols.time > 1500)) {
    currentFileSymbols = { doc, time: now, symbols: parseLatexSource(doc.toString(), '') }
  }
  return currentFileSymbols.symbols
}

const documentCompletionItems = (editor: EditorView, kind: 'reference' | 'citation' | 'command' | 'environment'): LatexCompletionItem[] => {
  const own = currentLatexSymbols(editor)
  const other = props.latexSymbols
  switch (kind) {
    case 'reference':
      return withExtraCompletionItems(labelCompletionItems(own.labels, true), labelCompletionItems(other?.labels ?? []))
    case 'citation':
      return withExtraCompletionItems(citationCompletionItems(own.citations), citationCompletionItems(other?.citations ?? []))
    case 'command':
    case 'environment': {
      const builtIn = kind === 'command' ? LATEX_COMMANDS : LATEX_ENVIRONMENTS
      return withExtraCompletionItems(builtIn, [
        ...macroCompletionItems(own.macros, kind),
        ...macroCompletionItems(other?.macros ?? [], kind),
      ])
    }
  }
}

/** The key being typed in a comma-separated argument (\cite{a, b|}). */
const lastArgumentKey = (argument: string) => argument.split(',').pop()?.trimStart() ?? ''

const getLatexCompletionContext = (editor: EditorView, force = false): LatexCompletionContext | null => {
  if (props.language !== 'latex' || props.readonly) return null

  const position = editor.state.selection.main.head
  const line = editor.state.doc.lineAt(position)
  const before = editor.state.sliceDoc(line.from, position)

  const environmentMatch = before.match(/\\begin\{([A-Za-z0-9*_-]*)$/)
  if (environmentMatch) {
    const query = environmentMatch[1]
    return {
      items: filterLatexCompletionItems(documentCompletionItems(editor, 'environment'), query).slice(0, 40),
      from: position - query.length,
      to: position,
    }
  }

  const packageMatch = before.match(/\\usepackage(?:\[[^\]]*\])?\{([A-Za-z0-9_.-]*)$/)
  if (packageMatch) {
    const query = packageMatch[1]
    return {
      items: filterLatexCompletionItems(LATEX_PACKAGES, query).slice(0, 40),
      from: position - query.length,
      to: position,
    }
  }

  // \ref \eqref \pageref \autoref \cref \Cref \nameref \vref \labelcref (not \href).
  const referenceMatch = before.match(/\\([A-Za-z]*ref)\*?\{([^}]*)$/)
  if (referenceMatch && referenceMatch[1] !== 'href') {
    const query = lastArgumentKey(referenceMatch[2])
    return {
      items: filterLatexCompletionItems(documentCompletionItems(editor, 'reference'), query).slice(0, 40),
      from: position - query.length,
      to: position,
    }
  }

  // \cite \citep \citet \parencite \textcite \autocite \nocite … with optional [..][..].
  const citationMatch = before.match(/\\[A-Za-z]*cite[A-Za-z]*\*?(?:\[[^\]]*\]){0,2}\{([^}]*)$/)
  if (citationMatch) {
    const query = lastArgumentKey(citationMatch[1])
    return {
      items: filterLatexCompletionItems(documentCompletionItems(editor, 'citation'), query).slice(0, 40),
      from: position - query.length,
      to: position,
    }
  }

  const commandMatch = before.match(/\\([A-Za-z]*)$/)
  if (commandMatch) {
    const query = commandMatch[1]
    return {
      items: filterLatexCompletionItems(documentCompletionItems(editor, 'command'), query).slice(0, 50),
      from: position - query.length - 1,
      to: position,
    }
  }

  if (force) return { items: LATEX_COMMANDS.slice(0, 50), from: position, to: position }
  return null
}

const positionLatexCompletion = () => {
  const editor = view.value
  const outer = editorOuter.value
  if (!editor || !outer || !latexCompletionVisible.value) return
  const coords = editor.coordsAtPos(editor.state.selection.main.head)
  if (!coords) return

  const outerRect = outer.getBoundingClientRect()
  const menuWidth = Math.min(360, Math.max(250, outerRect.width - 20))
  const menuHeight = latexCompletionMenu.value?.getBoundingClientRect().height || 260
  const left = Math.max(8, Math.min(coords.left - outerRect.left, Math.max(8, outerRect.width - menuWidth - 8)))
  let top = coords.bottom - outerRect.top + 4
  if (top + menuHeight > outerRect.height) top = Math.max(8, coords.top - outerRect.top - menuHeight - 4)
  latexCompletionLeft.value = left
  latexCompletionTop.value = top
}

const hideLatexCompletion = () => {
  latexCompletionVisible.value = false
  latexCompletionItems.value = []
  latexCompletionIndex.value = 0
}

const refreshLatexCompletion = (editor: EditorView, force = false) => {
  const context = getLatexCompletionContext(editor, force)
  if (!context || !context.items.length) {
    hideLatexCompletion()
    return false
  }

  latexCompletionItems.value = context.items
  latexCompletionFrom.value = context.from
  latexCompletionTo.value = context.to
  latexCompletionIndex.value = Math.min(latexCompletionIndex.value, context.items.length - 1)
  latexCompletionVisible.value = true
  window.requestAnimationFrame(positionLatexCompletion)
  return true
}

const applyLatexCompletion = (index = latexCompletionIndex.value) => {
  const editor = view.value
  const item = latexCompletionItems.value[index]
  if (!editor || !item) return

  const from = latexCompletionFrom.value
  // An environment brings its own closing brace; replace the auto-paired one.
  const to = item.kind === 'environment' && editor.state.sliceDoc(latexCompletionTo.value, latexCompletionTo.value + 1) === '}'
    ? latexCompletionTo.value + 1
    : latexCompletionTo.value
  // Multi-line inserts (\begin … \end) keep the current line's indentation.
  const indent = /^[ \t]*/.exec(editor.state.doc.lineAt(from).text)?.[0] ?? ''
  const offset = Math.min(item.cursorOffset ?? item.insert.length, item.insert.length)
  const indented = (text: string) => (indent ? text.replace(/\n/g, `\n${indent}`) : text)
  const insert = indented(item.insert)
  const cursor = from + indented(item.insert.slice(0, offset)).length
  editor.dispatch({
    changes: { from, to, insert },
    selection: EditorSelection.cursor(cursor),
    scrollIntoView: true,
    userEvent: 'input.complete',
  })
  hideLatexCompletion()
  editor.focus()
}

const handleLatexCompletionKeydown = (event: KeyboardEvent, editor: EditorView) => {
  const isLatex = props.language === 'latex' && !props.readonly
  if (!isLatex) return false

  if (latexCompletionVisible.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      latexCompletionIndex.value = (latexCompletionIndex.value + 1) % latexCompletionItems.value.length
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      latexCompletionIndex.value = (latexCompletionIndex.value - 1 + latexCompletionItems.value.length) % latexCompletionItems.value.length
      return true
    }
    if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault()
      applyLatexCompletion()
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      hideLatexCompletion()
      return true
    }
  }

  if ((event.ctrlKey || event.metaKey) && event.code === 'Space') {
    event.preventDefault()
    refreshLatexCompletion(editor, true)
    return true
  }
  return false
}

const handleEditorKeydown = (event: KeyboardEvent, editor: EditorView) => {
  if (handleLatexCompletionKeydown(event, editor)) return true
  if (event.key === 'Escape' && hideLatexMathPreview(editor)) {
    event.preventDefault()
    return true
  }
  if (!props.readonly
    && !event.isComposing && !editor.composing && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const command = event.key === 'Backspace' ? deleteEditorPair(props.language) : insertEditorPair(event.key, props.language)
    if (command(editor)) {
      event.preventDefault()
      return true
    }
  }
  return false
}

// ── Custom find/replace panel ──
// The stock CodeMirror panel crams find+replace+3 checkboxes into one strip.
// This compact panel shows search only; Mod-h (or the toggle icon) reveals the
// replace row. Buttons are icon-only with tooltips.
let panelWantsReplace = false

const svgIcon = (paths: string, size = 15) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  el.setAttribute('viewBox', '0 0 24 24')
  el.setAttribute('width', String(size))
  el.setAttribute('height', String(size))
  el.setAttribute('fill', 'none')
  el.setAttribute('stroke', 'currentColor')
  el.setAttribute('stroke-width', '2')
  el.setAttribute('stroke-linecap', 'round')
  el.setAttribute('stroke-linejoin', 'round')
  el.innerHTML = paths
  return el
}

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  prev: '<polyline points="18 15 12 9 6 15"/>',
  next: '<polyline points="6 9 12 15 18 9"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  swap: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  replaceOne: '<path d="M11 4H4v7"/><path d="M4 4l7 7"/><rect x="13" y="13" width="8" height="8" rx="1"/>',
  replaceAll: '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/><path d="M11 11l2 2"/>',
  goto: '<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>',
  enter: '<polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
}

function createFindPanel(view: EditorView): Panel {
  const query = getSearchQuery(view.state)

  const dom = document.createElement('div')
  dom.className = 'cmx-find'

  const commit = () => {
    const next = new SearchQuery({
      search: searchInput.value,
      replace: replaceInput.value,
      caseSensitive: caseBtn.classList.contains('on'),
      wholeWord: wordBtn.classList.contains('on'),
    })
    if (!next.eq(getSearchQuery(view.state))) {
      view.dispatch({ effects: setSearchQuery.of(next) })
    }
  }

  const iconBtn = (icon: keyof typeof ICONS, title: string, onclick: () => void, extraClass = '') => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `cmx-find-btn ${extraClass}`.trim()
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.appendChild(svgIcon(ICONS[icon]))
    btn.onclick = onclick
    return btn
  }

  const textToggle = (label: string, title: string, initial: boolean) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'cmx-find-toggle'
    btn.textContent = label
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.classList.toggle('on', initial)
    btn.onclick = () => {
      btn.classList.toggle('on')
      commit()
    }
    return btn
  }

  // ── search row ──
  const searchRow = document.createElement('div')
  searchRow.className = 'cmx-find-row'

  const searchWrap = document.createElement('div')
  searchWrap.className = 'cmx-find-field'
  searchWrap.appendChild(svgIcon(ICONS.search, 14))

  const searchInput = document.createElement('input')
  searchInput.type = 'text'
  searchInput.placeholder = '查找'
  searchInput.setAttribute('aria-label', '查找')
  searchInput.setAttribute('main-field', 'true')
  searchInput.value = query.search
  searchInput.onkeyup = commit
  searchInput.onchange = commit
  searchWrap.appendChild(searchInput)

  // "current/total" like VS Code; capped so huge documents stay responsive.
  const matchCount = document.createElement('span')
  matchCount.className = 'cmx-find-count'
  matchCount.setAttribute('aria-live', 'polite')
  searchWrap.appendChild(matchCount)
  const refreshMatchCount = () => {
    const current = getSearchQuery(view.state)
    if (!current.search || !current.valid) {
      matchCount.textContent = ''
      matchCount.classList.remove('empty')
      return
    }
    const selection = view.state.selection.main
    const cursor = current.getCursor(view.state)
    let total = 0
    let active = 0
    for (let match = cursor.next(); !match.done; match = cursor.next()) {
      total++
      if (match.value.from === selection.from && match.value.to === selection.to) active = total
      if (total >= 9999) break
    }
    matchCount.textContent = total ? (active ? `${active}/${total}` : `${total}`) : '无结果'
    matchCount.classList.toggle('empty', !total)
  }

  const caseBtn = textToggle('Aa', '区分大小写', query.caseSensitive)
  const wordBtn = textToggle('W', '全词匹配', query.wholeWord)
  searchWrap.appendChild(caseBtn)
  searchWrap.appendChild(wordBtn)
  searchRow.appendChild(searchWrap)

  searchRow.appendChild(iconBtn('prev', '上一个 (Shift+Enter)', () => { findPrevious(view) }))
  searchRow.appendChild(iconBtn('next', '下一个 (Enter)', () => { findNext(view) }))

  const replaceToggleBtn = iconBtn('swap', '切换替换 (Ctrl+H)', () => setReplaceVisible(!replaceVisible))
  if (!view.state.readOnly) searchRow.appendChild(replaceToggleBtn)

  searchRow.appendChild(iconBtn('close', '关闭 (Esc)', () => { closeSearchPanel(view) }, 'cmx-find-close'))

  // ── replace row ──
  const replaceRow = document.createElement('div')
  replaceRow.className = 'cmx-find-row cmx-find-replace-row'

  const replaceWrap = document.createElement('div')
  replaceWrap.className = 'cmx-find-field'
  replaceWrap.appendChild(svgIcon(ICONS.swap, 14))

  const replaceInput = document.createElement('input')
  replaceInput.type = 'text'
  replaceInput.placeholder = '替换为'
  replaceInput.setAttribute('aria-label', '替换为')
  replaceInput.value = query.replace
  replaceInput.onkeyup = commit
  replaceInput.onchange = commit
  replaceWrap.appendChild(replaceInput)
  replaceRow.appendChild(replaceWrap)

  replaceRow.appendChild(iconBtn('replaceOne', '替换当前 (Enter)', () => { replaceNext(view) }))
  replaceRow.appendChild(iconBtn('replaceAll', '全部替换', () => { replaceAll(view) }))

  let replaceVisible = false
  const setReplaceVisible = (on: boolean) => {
    replaceVisible = on && !view.state.readOnly
    panelWantsReplace = replaceVisible
    replaceRow.style.display = replaceVisible ? '' : 'none'
    replaceToggleBtn.classList.toggle('on', replaceVisible)
    if (replaceVisible) replaceInput.focus()
  }
  setReplaceVisible(panelWantsReplace)

  dom.appendChild(searchRow)
  dom.appendChild(replaceRow)

  dom.onkeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      closeSearchPanel(view)
      view.focus()
    } else if (e.key === 'Enter' && e.target === searchInput) {
      e.preventDefault()
      ;(e.shiftKey ? findPrevious : findNext)(view)
    } else if (e.key === 'Enter' && e.target === replaceInput) {
      e.preventDefault()
      replaceNext(view)
    } else if ((e.key === 'h' || e.key === 'H') && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      setReplaceVisible(!replaceVisible)
    }
  }

  return {
    dom,
    top: true,
    mount: () => {
      searchInput.focus()
      searchInput.select()
      refreshMatchCount()
    },
    update: (update) => {
      const queryChanged = update.transactions.some(tr => tr.effects.some(effect => effect.is(setSearchQuery)))
      if (queryChanged || update.docChanged || update.selectionSet) refreshMatchCount()
      for (const tr of update.transactions) {
        for (const effect of tr.effects) {
          if (effect.is(setSearchQuery)) {
            const q = effect.value as SearchQuery
            if (q.search !== searchInput.value) searchInput.value = q.search
            if (q.replace !== replaceInput.value) replaceInput.value = q.replace
            caseBtn.classList.toggle('on', q.caseSensitive)
            wordBtn.classList.toggle('on', q.wholeWord)
          }
        }
      }
    },
  }
}

function openFindPanel(withReplace: boolean) {
  const v = view.value
  if (!v) return
  panelWantsReplace = withReplace && !props.readonly
  // Re-open to rebuild when toggling modes; openSearchPanel is a no-op refocus
  // if the panel already exists, so close it first when the mode differs.
  closeSearchPanel(v)
  v.focus()
  openSearchPanel(v)
}

// ── Go to line (Ctrl+G) ──
// Floating panel in the find panel's style instead of CodeMirror's stock dialog.
const setGotoLineOpen = StateEffect.define<boolean>()

function createGotoLinePanel(view: EditorView): Panel {
  const dom = document.createElement('div')
  dom.className = 'cmx-find cmx-goto'
  const row = document.createElement('div')
  row.className = 'cmx-find-row'

  const field = document.createElement('div')
  field.className = 'cmx-find-field'
  field.appendChild(svgIcon(ICONS.goto, 14))
  const input = document.createElement('input')
  input.type = 'text'
  input.inputMode = 'numeric'
  input.placeholder = `行号，或 行:列（共 ${view.state.doc.lines} 行）`
  input.setAttribute('aria-label', '跳转到行')
  input.setAttribute('main-field', 'true')
  input.oninput = () => field.classList.remove('invalid')
  field.appendChild(input)
  row.appendChild(field)

  const close = () => {
    view.dispatch({ effects: setGotoLineOpen.of(false) })
    view.focus()
  }
  const go = () => {
    const currentLine = view.state.doc.lineAt(view.state.selection.main.head).number
    const target = resolveGotoLine(input.value, view.state.doc, currentLine)
    if (target === null) {
      field.classList.add('invalid')
      return
    }
    view.dispatch({
      selection: EditorSelection.cursor(target),
      effects: [setGotoLineOpen.of(false), EditorView.scrollIntoView(target, { y: 'center' })],
      userEvent: 'select',
    })
    view.focus()
  }
  const button = (icon: keyof typeof ICONS, title: string, onclick: () => void, extraClass = '') => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `cmx-find-btn ${extraClass}`.trim()
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.appendChild(svgIcon(ICONS[icon]))
    btn.onclick = onclick
    return btn
  }
  row.appendChild(button('enter', '跳转 (Enter)', go))
  row.appendChild(button('close', '关闭 (Esc)', close, 'cmx-find-close'))
  dom.appendChild(row)

  dom.onkeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      go()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  }

  return {
    dom,
    top: true,
    mount: () => {
      input.value = String(view.state.doc.lineAt(view.state.selection.main.head).number)
      input.focus()
      input.select()
    },
  }
}

const gotoLineField = StateField.define<boolean>({
  create: () => false,
  update(open, tr) {
    for (const effect of tr.effects) if (effect.is(setGotoLineOpen)) open = effect.value
    return open
  },
  provide: field => showPanel.from(field, open => (open ? createGotoLinePanel : null)),
})

function openGotoLine(target: EditorView | undefined = view.value) {
  if (!target) return false
  if (target.state.field(gotoLineField, false)) {
    const input = target.dom.querySelector<HTMLInputElement>('.cmx-goto input')
    input?.focus()
    input?.select()
  } else {
    target.dispatch({ effects: setGotoLineOpen.of(true) })
  }
  return true
}

function buildExtensions(withCollab = true): Extension[] {
  return [
    gutterConf.of(gutterExtension(props.lineNumbers)),
    history(),
    drawSelection(),
    dropCursor(),
    // Multiple cursors: Ctrl+D, Ctrl+Shift+L, Ctrl+Alt+↑/↓, Ctrl+click,
    // and Alt+drag for rectangular (column) selections.
    EditorState.allowMultipleSelections.of(true),
    rectangularSelection(),
    crosshairCursor(),
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    highlightSelectionMatches({ minSelectionLength: 2, maxMatches: 300 }),
    themeConf.of(editorThemeExtension(themeStore.editor.theme, isDark())),
    EditorView.domEventHandlers({ keydown: handleEditorKeydown }),
    search({ top: true, createPanel: createFindPanel }),
    gotoLineField,
    editorDiagnostics,
    keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          emit('save')
          return true
        },
      },
      {
        // Overleaf's recompile shortcut; elsewhere it stays "insert blank line".
        key: 'Mod-Enter',
        run: () => {
          if (props.language !== 'latex') return false
          emit('run')
          return true
        },
      },
      {
        key: 'Mod-h',
        preventDefault: true,
        run: () => {
          openFindPanel(true)
          return true
        },
      },
      // VS Code muscle memory: Ctrl+G jumps to a line; F3 / Enter find the next match.
      { key: 'Mod-g', preventDefault: true, run: openGotoLine },
      // Ctrl+Shift+O: go to a section, figure, table or label (LaTeX / Markdown).
      { key: 'Mod-Shift-o', run: () => openSymbolPicker() },
      { key: 'Mod-Alt-g', preventDefault: true, run: openGotoLine },
      ...searchKeymap,
      ...foldKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
    ]),
    baseTheme,
    fontConf.of(fontTheme(props.fontSize)),
    tabConf.of(tabExtension(props.tabSize)),
    wrapConf.of(props.lineWrap ? EditorView.lineWrapping : []),
    lineWidthConf.of(lineWidthExtension(lineWidthLimit())),
    languageConf.of(languageExtension(props.language)),
    editableConf.of(editableExtension()),
    collabConf.of(withCollab ? collabExtension() : []),
    markdownLiveConf.of(markdownLiveExtension()),
    EditorView.updateListener.of(onEditorUpdate),
  ]
}

function onEditorUpdate(update: ViewUpdate) {
  if (update.docChanged) {
    // The Y.Text binding publishes collaborative changes to the parent; only
    // plain documents report through v-model.
    if (!props.collabYText) {
      const value = update.state.doc.toString()
      if (value !== props.modelValue) emit('update:modelValue', value)
    }
    if (update.transactions.some(tr => tr.isUserEvent('input') || tr.isUserEvent('delete'))) pauseCaretAnimation()
    outlineDirty = true
    searchMarksDirty = true
    scheduleOverviewDraw(true)
  }
  if (update.docChanged || update.selectionSet) {
    updateCursorStats(update.state)
    if (props.language === 'latex') refreshLatexCompletion(update.view)
    if (!update.docChanged) scheduleOverviewDraw()
  }
  if (searchPanelOpen(update.startState) !== searchPanelOpen(update.state)
    || update.transactions.some(tr => tr.effects.some(effect => effect.is(setSearchQuery)))) {
    searchMarksDirty = true
    scheduleOverviewDraw()
  }
  if (update.geometryChanged) {
    scheduleOverviewDraw(true)
    measurePreferredWidth()
  }
}

// Width the editor needs to show maxLineWidth characters without wrapping
// earlier: gutters + text column + overview rail. Lets a split layout size the
// editor pane to its content and hand the rest to the other pane.
const preferredWidth = ref(0)
const preferredWidthStyle = computed(() => (preferredWidth.value > 0
  ? { '--code-editor-preferred-width': `${preferredWidth.value}px` }
  : undefined))

function measurePreferredWidth() {
  const editor = view.value
  if (!editor) return
  const chars = lineWidthLimit()
  if (!chars) {
    preferredWidth.value = 0
    return
  }
  editor.requestMeasure({
    key: preferredWidthMeasureKey,
    read: (v) => {
      const gutters = v.dom.querySelector<HTMLElement>('.cm-gutters')?.offsetWidth ?? 0
      const rail = overviewRail.value?.offsetWidth ?? 0
      return Math.ceil(gutters + chars * v.defaultCharacterWidth + LINE_PADDING_PX + rail + 2)
    },
    write: (width) => {
      if (width !== preferredWidth.value) preferredWidth.value = width
    },
  })
}
const preferredWidthMeasureKey = {}

// Same CJK-aware counting as the parent's document stats: CJK per codepoint,
// latin runs per word.
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/g
function countWords(text: string) {
  const cjk = text.match(CJK_RE)?.length || 0
  const latin = text.replace(CJK_RE, ' ').match(/[A-Za-z0-9_'\u2019-]+/g)?.length || 0
  return cjk + latin
}

function updateCursorStats(state: EditorState) {
  const main = state.selection.main
  const line = state.doc.lineAt(main.head)
  cursorLine.value = line.number
  cursorColumn.value = main.head - line.from + 1
  cursorCount.value = state.selection.ranges.length
  let chars = 0
  let words = 0
  for (const range of state.selection.ranges) {
    if (range.empty) continue
    chars += range.to - range.from
    words += countWords(state.sliceDoc(range.from, range.to))
  }
  selectedChars.value = chars
  selectedWords.value = words
  emit('cursor', cursorLine.value, cursorColumn.value)
}

// ── Smooth caret ──
// The primary caret glides between explicit moves (clicks, arrows, jumps) but
// follows typing instantly, like VS Code's "explicit" smooth caret mode.
const shell = ref<HTMLDivElement>()
let caretTimer: number | undefined
function pauseCaretAnimation() {
  const element = shell.value
  if (!element) return
  element.classList.add('caret-still')
  if (caretTimer !== undefined) window.clearTimeout(caretTimer)
  caretTimer = window.setTimeout(() => {
    caretTimer = undefined
    element.classList.remove('caret-still')
  }, 220)
}

// ── Document switching ──
// One EditorView lives for the whole session. Switching files swaps whole
// EditorStates, so every document keeps its own undo history, selection, folds
// and scroll position, and the view never remounts or flashes.
type ScrollSnapshot = ReturnType<EditorView['scrollSnapshot']>

/** docKey currently on screen; null until the first document is shown. */
let displayedKey: string | undefined | null = null
let displayedYText: Y.Text | null = null

const incomingText = () => (props.collabYText ? props.collabYText.toString() : props.modelValue)

function stashDocument(editor: EditorView) {
  if (!displayedKey) return
  editorDocumentCache.set(displayedKey, { state: editor.state, scroll: editor.scrollSnapshot() })
}

function showDocument(editor: EditorView) {
  stashDocument(editor)
  const key = props.docKey
  const cached = key ? editorDocumentCache.get(key) : undefined
  const text = incomingText()
  let state: EditorState
  let scroll: ScrollSnapshot | undefined
  if (cached) {
    // Rebuild the configuration for this editor instance and catch up with
    // edits made while the document was in the background (agent, other
    // tabs). History, folds and selection survive both.
    const patch = minimalTextChange(cached.state.doc.toString(), text)
    const tr = cached.state.update({
      changes: patch ?? undefined,
      effects: StateEffect.reconfigure.of(buildExtensions()),
      annotations: nonHistoryAnnotations(),
    })
    state = tr.state
    scroll = cached.scroll?.map(tr.changes)
  } else {
    state = EditorState.create({ doc: text, extensions: buildExtensions() })
  }

  pauseCaretAnimation()
  hideLatexCompletion()
  currentFileSymbols = null
  editor.setState(state)
  displayedKey = key
  displayedYText = props.collabYText ?? null
  if (scroll) editor.dispatch({ effects: scroll })
  else editor.scrollDOM.scrollTo({ top: 0, left: 0 })
  if (props.language === 'latex' || props.language === 'markdown') {
    editor.dispatch({ effects: focusLatexMathPreview.of(editor.hasFocus) })
  }
  applyDiagnostics(editor)
  outlineDirty = true
  searchMarksDirty = true
  updateCursorStats(editor.state)
  scheduleOverviewDraw()
  // setState does not notify update listeners; the gutter may have resized.
  measurePreferredWidth()
}

// The same key again is a no-op, so a cached document keeps markers that have
// followed its edits since the build.
function applyDiagnostics(editor: EditorView) {
  editor.dispatch({ effects: setEditorDiagnostics.of(props.diagnostics ?? { key: '', items: [] }) })
}

function reconcileDocument() {
  const editor = view.value
  // Keep the previous document until the parent has finished loading.
  if (!editor || props.suspended) return
  if (props.docKey !== displayedKey) {
    showDocument(editor)
    return
  }
  const ytext = props.collabYText ?? null
  if (ytext !== displayedYText) {
    // Same document, new live binding (opened, reconnected or dropped).
    const patch = minimalTextChange(editor.state.doc.toString(), incomingText())
    displayedYText = ytext
    editor.dispatch({
      changes: patch ?? undefined,
      effects: collabConf.reconfigure(collabExtension()),
      annotations: nonHistoryAnnotations(),
    })
    return
  }
  if (!ytext) {
    const patch = minimalTextChange(editor.state.doc.toString(), props.modelValue)
    if (patch) editor.dispatch({ changes: patch, annotations: nonHistoryAnnotations() })
  }
}

// ── Overview rail ──
// A slim overview ruler that doubles as the vertical scrollbar: section
// landmarks (Markdown/LaTeX), search matches and cursors are drawn at their
// document position, and the thumb shows the visible viewport.
const MAX_SEARCH_MARKS = 2000
let overviewFrame: number | undefined
let overviewTimer: number | undefined
let overviewResizeObserver: ResizeObserver | undefined
let outlineDirty = true
let searchMarksDirty = true
let outlineCache: OutlineSection[] = []
let searchMarks: number[] = []
let overviewGrabOffset = 0

function scheduleOverviewDraw(afterInput = false) {
  if (overviewTimer !== undefined) window.clearTimeout(overviewTimer)
  overviewTimer = undefined
  if (overviewFrame !== undefined) window.cancelAnimationFrame(overviewFrame)
  overviewFrame = undefined
  const schedule = () => {
    overviewFrame = window.requestAnimationFrame(() => {
      overviewFrame = undefined
      drawOverview()
      updateOverviewThumb()
    })
  }
  // Re-scanning the document is not part of a keystroke's critical path.
  if (afterInput) overviewTimer = window.setTimeout(() => { overviewTimer = undefined; schedule() }, 140)
  else schedule()
}

function refreshOverviewData(state: EditorState) {
  if (outlineDirty) {
    outlineCache = outlineSections(state.doc.iterLines(), props.language)
    outlineDirty = false
  }
  if (searchMarksDirty) {
    searchMarks = []
    const query = getSearchQuery(state)
    if (searchPanelOpen(state) && query.search && query.valid) {
      const cursor = query.getCursor(state)
      for (let match = cursor.next(); !match.done && searchMarks.length < MAX_SEARCH_MARKS; match = cursor.next()) {
        searchMarks.push(match.value.from)
      }
    }
    searchMarksDirty = false
  }
}

/** Rail y coordinate (px) of a document position, in scrollHeight proportion. */
function overviewY(editor: EditorView, pos: number, railHeight: number) {
  const scrollHeight = Math.max(1, editor.scrollDOM.scrollHeight)
  return ((editor.documentPadding.top + editor.lineBlockAt(pos).top) / scrollHeight) * railHeight
}

function drawOverview() {
  const canvas = overviewCanvas.value
  const rail = overviewRail.value
  const editor = view.value
  if (!canvas || !rail || !editor) return

  const rect = rail.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const dpr = window.devicePixelRatio || 1
  const width = Math.max(1, Math.floor(rect.width * dpr))
  const height = Math.max(1, Math.floor(rect.height * dpr))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  const { state } = editor
  refreshOverviewData(state)
  const styles = getComputedStyle(document.documentElement)
  const color = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  const primary = color('--color-primary', '#6366f1')
  const secondary = color('--color-text-secondary', '#71717a')
  const warning = color('--color-warning', '#f59e0b')
  const w = rect.width
  const yAt = (pos: number) => Math.min(rect.height - 2, overviewY(editor, pos, rect.height))

  // Section landmarks; top-level headings are the widest and use the accent.
  for (const section of outlineCache) {
    if (section.line > state.doc.lines) continue
    const y = yAt(state.doc.line(section.line).from)
    ctx.globalAlpha = section.level === 1 ? 0.85 : 0.5
    ctx.fillStyle = section.level === 1 ? primary : secondary
    const span = section.level === 1 ? w - 4 : section.level === 2 ? (w - 4) * 0.66 : (w - 4) * 0.42
    ctx.fillRect(2, y, span, section.level === 1 ? 2.5 : 2)
  }

  // Compiler errors / warnings at the left edge.
  const errorColor = color('--color-error', '#ef4444')
  ctx.globalAlpha = 0.9
  for (const { from, diagnostic } of editorDiagnosticLines(state)) {
    ctx.fillStyle = diagnostic.severity === 'error' ? errorColor : warning
    ctx.fillRect(0, yAt(from), 4, 3)
  }

  // Search matches on the right half; skip marks that would overdraw.
  ctx.globalAlpha = 0.95
  ctx.fillStyle = warning
  let lastY = -10
  for (const pos of searchMarks) {
    const y = yAt(pos)
    if (y - lastY < 1) continue
    lastY = y
    ctx.fillRect(w / 2, y, w / 2 - 2, 2)
  }

  // Cursors across the full width.
  ctx.globalAlpha = 1
  ctx.fillStyle = primary
  for (const range of state.selection.ranges) ctx.fillRect(1, yAt(range.head), w - 2, 2)
}

function updateOverviewThumb() {
  const scroller = view.value?.scrollDOM
  const rail = overviewRail.value
  if (!scroller || !rail) return
  const railHeight = rail.clientHeight
  const { scrollHeight, clientHeight, scrollTop } = scroller
  overviewScrollable.value = scrollHeight > clientHeight + 1
  if (!railHeight || !overviewScrollable.value) {
    overviewThumbStyle.value = { top: '0px', height: '0px' }
    return
  }
  const thumbHeight = Math.max(24, (clientHeight / scrollHeight) * railHeight)
  const top = Math.min(railHeight - thumbHeight, (scrollTop / scrollHeight) * railHeight)
  overviewThumbStyle.value = { top: `${top}px`, height: `${thumbHeight}px` }
}

function scrollFromOverview(clientY: number) {
  const scroller = view.value?.scrollDOM
  const rail = overviewRail.value
  if (!scroller || !rail) return
  const rect = rail.getBoundingClientRect()
  const top = clientY - rect.top - overviewGrabOffset
  scroller.scrollTop = (top / Math.max(1, rect.height)) * scroller.scrollHeight
  updateOverviewThumb()
}

function handleOverviewPointerDown(event: PointerEvent) {
  const rail = overviewRail.value
  if (event.button !== 0 || !rail || !overviewScrollable.value) return
  event.preventDefault()
  const rect = rail.getBoundingClientRect()
  const y = event.clientY - rect.top
  const thumbTop = parseFloat(overviewThumbStyle.value.top) || 0
  const thumbHeight = parseFloat(overviewThumbStyle.value.height) || 0
  // Grabbing the thumb keeps the grab point; clicking the track centers the
  // thumb there and keeps dragging from that point.
  overviewGrabOffset = y >= thumbTop && y <= thumbTop + thumbHeight ? y - thumbTop : thumbHeight / 2
  overviewDragging.value = true
  overviewTitle.value = ''
  rail.setPointerCapture(event.pointerId)
  scrollFromOverview(event.clientY)
}

function handleOverviewPointerMove(event: PointerEvent) {
  if (overviewDragging.value) {
    scrollFromOverview(event.clientY)
    return
  }
  updateOverviewTitle(event.clientY)
}

function handleOverviewPointerUp(event: PointerEvent) {
  if (!overviewDragging.value) return
  overviewDragging.value = false
  if (overviewRail.value?.hasPointerCapture(event.pointerId)) overviewRail.value.releasePointerCapture(event.pointerId)
}

// Hovering near a section landmark names it in the tooltip.
function updateOverviewTitle(clientY: number) {
  const editor = view.value
  const rail = overviewRail.value
  let title = ''
  if (editor && rail && outlineCache.length) {
    const rect = rail.getBoundingClientRect()
    const pointer = clientY - rect.top
    let bestLine = 0
    let bestDistance = 6
    for (const section of outlineCache) {
      if (section.line > editor.state.doc.lines) continue
      const distance = Math.abs(overviewY(editor, editor.state.doc.line(section.line).from, rect.height) - pointer)
      if (distance < bestDistance) {
        bestLine = section.line
        bestDistance = distance
      }
    }
    if (bestLine) title = editor.state.doc.line(bestLine).text.trim().replace(/^#+\s*/, '').slice(0, 80)
  }
  if (title !== overviewTitle.value) overviewTitle.value = title
}

function getScrollLine() {
  const v = view.value
  const scroller = v?.scrollDOM
  if (!v || !scroller) return 1
  const block = v.lineBlockAtHeight(Math.max(0, scroller.scrollTop + 1))
  return v.state.doc.lineAt(block.from).number
}

function scrollToLine(line: number, behavior: ScrollBehavior = 'auto') {
  const v = view.value
  const scroller = v?.scrollDOM
  if (!v || !scroller) return
  const lineNumber = Math.min(v.state.doc.lines, Math.max(1, Math.round(line)))
  const block = v.lineBlockAt(v.state.doc.line(lineNumber).from)
  scroller.scrollTo({ top: Math.max(0, block.top), behavior })
  updateOverviewThumb()
}

let scrollFrame: number | undefined
function handleEditorScroll() {
  if (scrollFrame !== undefined) return
  scrollFrame = window.requestAnimationFrame(() => {
    scrollFrame = undefined
    updateOverviewThumb()
    if (latexCompletionVisible.value) positionLatexCompletion()
    emit('scroll', getScrollLine())
  })
}

onMounted(() => {
  // Start from an empty placeholder (without the Y.Text binding, whose
  // document must match); reconcileDocument shows the real document as soon as
  // the parent is not loading.
  view.value = new EditorView({
    parent: host.value!,
    state: EditorState.create({ doc: '', extensions: buildExtensions(false) }),
  })
  view.value.scrollDOM.addEventListener('scroll', handleEditorScroll, { passive: true })
  reconcileDocument()
  overviewResizeObserver = new ResizeObserver(() => scheduleOverviewDraw())
  if (overviewRail.value) overviewResizeObserver.observe(overviewRail.value)
  scheduleOverviewDraw()
  measurePreferredWidth()
  updateCursorStats(view.value.state)
  // CodeMirror's dark flag only affects a few built-in defaults; keep it in sync.
  themeObserver = new MutationObserver(syncEditorTheme)
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
})

let themeObserver: MutationObserver | undefined
function syncEditorTheme() {
  view.value?.dispatch({
    effects: themeConf.reconfigure(editorThemeExtension(themeStore.editor.theme, isDark())),
  })
  scheduleOverviewDraw()
}

watch([() => props.readonly, () => props.suspended], ([readonly]) => {
  if (readonly) hideLatexCompletion()
  view.value?.dispatch({ effects: editableConf.reconfigure(editableExtension()) })
})

// Registered before the document watcher so a combined file + language change
// is applied once, by the document swap.
watch(() => props.language, (lang) => {
  if (lang !== 'latex') hideLatexCompletion()
  const editor = view.value
  if (!editor || props.suspended || props.docKey !== displayedKey) return
  outlineDirty = true
  editor.dispatch({ effects: [languageConf.reconfigure(languageExtension(lang)), markdownLiveConf.reconfigure(markdownLiveExtension())] })
  if (lang === 'latex' || lang === 'markdown') {
    editor.dispatch({ effects: focusLatexMathPreview.of(editor.hasFocus) })
  }
  scheduleOverviewDraw()
})

watch(
  [() => props.docKey, () => props.collabYText, () => props.suspended, () => props.modelValue],
  reconcileDocument,
)

// Only for the document on screen; a pending swap applies them itself.
watch(() => props.diagnostics, () => {
  const editor = view.value
  if (!editor || props.suspended || props.docKey !== displayedKey) return
  applyDiagnostics(editor)
  scheduleOverviewDraw()
})

// Give command completion priority: resume the formula preview once its menu
// closes, rather than placing two floating panels on top of each other.
watch(latexCompletionVisible, (visible) => {
  view.value?.dispatch({ effects: blockLatexMathPreview.of(visible) })
})

watch([() => props.markdownLive, () => themeStore.editor.markdownFontSize], () => {
  view.value?.dispatch({ effects: markdownLiveConf.reconfigure(markdownLiveExtension()) })
})

watch(() => themeStore.editor.theme, syncEditorTheme)

watch(() => props.fontSize, (size) => {
  view.value?.dispatch({ effects: fontConf.reconfigure(fontTheme(size)) })
  measurePreferredWidth()
})

watch(() => props.tabSize, (n) => {
  view.value?.dispatch({ effects: tabConf.reconfigure(tabExtension(n)) })
})

watch(() => props.lineWrap, (on) => {
  view.value?.dispatch({ effects: wrapConf.reconfigure(on ? EditorView.lineWrapping : []) })
})

watch([() => props.lineWrap, () => props.maxLineWidth], () => {
  view.value?.dispatch({ effects: lineWidthConf.reconfigure(lineWidthExtension(lineWidthLimit())) })
  measurePreferredWidth()
})

watch(() => props.lineNumbers, (on) => {
  view.value?.dispatch({ effects: gutterConf.reconfigure(gutterExtension(on)) })
})

const setCursorPosition = (lineNumber: number, columnNumber = 1) => {
  const editor = view.value
  if (!editor) return
  const line = editor.state.doc.line(Math.max(1, Math.min(editor.state.doc.lines, Math.round(lineNumber))))
  const column = Math.max(1, Math.round(columnNumber))
  const position = Math.min(line.to, line.from + column - 1)
  editor.dispatch({ selection: EditorSelection.cursor(position), scrollIntoView: true })
  editor.focus()
}

defineExpose({
  openSearch: () => openFindPanel(false),
  openReplace: () => openFindPanel(true),
  openGotoLine: () => openGotoLine(),
  openSymbols: () => openSymbolPicker(),
  focus: () => view.value?.focus(),
  getScrollLine,
  scrollToLine,
  getCursorPosition: () => ({ line: cursorLine.value, column: cursorColumn.value }),
  setCursorPosition,
})

onBeforeUnmount(() => {
  // Keep this document's state for the next editor instance (e.g. after an
  // image or PDF was shown in between).
  if (view.value) stashDocument(view.value)
  themeObserver?.disconnect()
  overviewResizeObserver?.disconnect()
  if (overviewFrame !== undefined) window.cancelAnimationFrame(overviewFrame)
  if (overviewTimer !== undefined) window.clearTimeout(overviewTimer)
  if (scrollFrame !== undefined) window.cancelAnimationFrame(scrollFrame)
  if (caretTimer !== undefined) window.clearTimeout(caretTimer)
  view.value?.scrollDOM.removeEventListener('scroll', handleEditorScroll)
  view.value?.destroy()
})
</script>

<template>
  <div ref="editorOuter" class="code-editor-outer" :class="{ 'is-suspended': suspended }" :style="preferredWidthStyle">
    <div class="code-editor-progress" aria-hidden="true" />
    <div ref="shell" class="code-editor-shell">
      <div ref="host" class="code-editor" :class="{ wraps: lineWrap }" />
      <div
        ref="overviewRail"
        class="code-overview"
        :class="{ dragging: overviewDragging, scrollable: overviewScrollable }"
        :title="overviewTitle || '拖动滚动，点击跳转'"
        @pointerdown="handleOverviewPointerDown"
        @pointermove="handleOverviewPointerMove"
        @pointerup="handleOverviewPointerUp"
        @pointercancel="handleOverviewPointerUp"
        @pointerleave="overviewTitle = ''"
      >
        <canvas ref="overviewCanvas" class="code-overview-canvas" />
        <div class="code-overview-thumb" :style="overviewThumbStyle" />
      </div>
    </div>
    <div
      v-if="latexCompletionVisible"
      ref="latexCompletionMenu"
      class="latex-completion-menu"
      :style="{ top: `${latexCompletionTop}px`, left: `${latexCompletionLeft}px` }"
      role="listbox"
      aria-label="LaTeX 补全"
      @mousedown.stop
    >
      <button
        v-for="(item, index) in latexCompletionItems"
        :key="`${item.kind}-${item.label}`"
        type="button"
        class="latex-completion-item"
        :class="{ active: index === latexCompletionIndex }"
        role="option"
        :aria-selected="index === latexCompletionIndex"
        @mousedown.prevent="applyLatexCompletion(index)"
      >
        <span class="latex-completion-label">{{ item.label }}</span>
        <span class="latex-completion-detail">{{ latexKindLabel(item.kind) }} · {{ item.detail }}</span>
      </button>
    </div>
    <div v-if="symbolPickerOpen" class="symbol-picker" role="dialog" aria-label="跳转到符号" @mousedown.stop>
      <input
        ref="symbolInput"
        v-model="symbolQuery"
        class="symbol-picker-input"
        :placeholder="language === 'latex' ? '跳转到章节、图表或标签…' : '跳转到标题…'"
        aria-label="筛选符号"
        spellcheck="false"
        @keydown="handleSymbolKeydown"
        @blur="closeSymbolPicker(false)"
      />
      <div ref="symbolList" class="symbol-picker-list" role="listbox">
        <button
          v-for="(item, index) in filteredSymbols"
          :key="`${item.line}-${item.kind}-${index}`"
          type="button"
          class="symbol-picker-item"
          :class="{ active: index === symbolIndex }"
          role="option"
          :aria-selected="index === symbolIndex"
          @mousedown.prevent="jumpToSymbol(item)"
          @mousemove="symbolIndex = index"
        >
          <span class="symbol-kind" :class="`is-${item.kind}`">{{ SYMBOL_KIND_LABEL[item.kind] }}</span>
          <span class="symbol-title" :style="{ paddingLeft: `${(item.level - 1) * 14}px` }">{{ item.title }}</span>
          <span class="symbol-line">{{ item.line }}</span>
        </button>
        <div v-if="!filteredSymbols.length" class="symbol-picker-empty">
          {{ symbolItems.length ? '没有匹配项' : language === 'latex' ? '当前文件还没有章节、图表或标签' : '当前文件还没有标题' }}
        </div>
      </div>
    </div>
    <slot
      name="statusbar"
      :line="cursorLine"
      :column="cursorColumn"
      :selected="selectedChars"
      :selected-words="selectedWords"
      :cursors="cursorCount"
      :open-goto-line="() => openGotoLine()"
      :open-symbols="() => openSymbolPicker()"
    />
  </div>
</template>

<style scoped>
.code-editor-outer {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.code-editor-shell {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  transition: opacity 160ms ease;
}
.code-editor {
  flex: 1;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
.code-editor :deep(.cm-editor) { height: 100%; }
.code-editor :deep(.cm-editor.cm-focused) { outline: none; }
.code-editor :deep(.cm-scroller) {
  overflow: auto;
  scroll-padding-bottom: var(--editor-scroll-bottom-gap, min(42vh, 360px));
}

/* Slow loads only: quick file switches complete before these delays, so the
   previous document is replaced in place without any visible flicker. */
.is-suspended .code-editor-shell {
  opacity: 0.6;
  transition-delay: 180ms;
}
.code-editor-progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 12;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
  opacity: 0;
  transition: opacity 160ms ease;
}
.code-editor-progress::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: -35%;
  width: 35%;
  border-radius: 999px;
  background: linear-gradient(90deg, transparent, var(--color-primary), transparent);
}
.is-suspended .code-editor-progress {
  opacity: 1;
  transition-delay: 180ms;
}
.is-suspended .code-editor-progress::after { animation: code-editor-progress 1.1s ease-in-out infinite; }
@keyframes code-editor-progress {
  from { left: -35%; }
  to { left: 100%; }
}

/* Smooth caret: glide between explicit moves, follow typing instantly. */
.code-editor :deep(.cm-cursor-primary) {
  transition:
    left 90ms cubic-bezier(0.22, 0.8, 0.3, 1),
    top 90ms cubic-bezier(0.22, 0.8, 0.3, 1),
    height 90ms ease;
}
.code-editor-shell.caret-still .code-editor :deep(.cm-cursor-primary) { transition: none; }
@media (prefers-reduced-motion: reduce) {
  .code-editor :deep(.cm-cursor-primary) { transition: none; }
}

/* Fold chevrons appear on gutter hover; folded lines keep theirs visible. */
.code-editor :deep(.cm-foldGutter .cm-gutterElement) {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 5px 0 1px;
}
.code-editor :deep(.cmx-fold-marker) {
  display: inline-flex;
  color: var(--color-text-muted);
  cursor: pointer;
  opacity: 0;
  transition: opacity 140ms ease, color 140ms ease, transform 160ms ease;
}
.code-editor :deep(.cm-gutters:hover .cmx-fold-marker) { opacity: 1; }
.code-editor :deep(.cmx-fold-marker:hover) { color: var(--color-text); }
.code-editor :deep(.cmx-fold-marker.is-folded) {
  color: var(--color-primary);
  opacity: 1;
  transform: rotate(-90deg);
}

/* Overview rail: replaces the native vertical scrollbar on desktop. */
.code-overview {
  position: relative;
  flex: 0 0 14px;
  width: 14px;
  height: 100%;
  overflow: hidden;
  border-left: 1px solid transparent;
  user-select: none;
  touch-action: none;
  transition: background 160ms ease, border-color 160ms ease;
}
.code-overview:hover,
.code-overview.dragging {
  border-left-color: rgba(var(--color-primary-rgb), 0.1);
  background: rgba(var(--color-bg-card-rgb), 0.3);
}
.code-overview-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.code-overview-thumb {
  position: absolute;
  left: 3px;
  right: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-text) 14%, transparent);
  opacity: 0;
  pointer-events: none;
  transition: opacity 200ms ease, background 160ms ease, left 160ms ease, right 160ms ease;
}
.code-overview.scrollable .code-overview-thumb { opacity: 1; }
.code-overview:hover .code-overview-thumb {
  left: 2px;
  right: 2px;
  background: color-mix(in srgb, var(--color-text) 22%, transparent);
}
.code-overview.dragging .code-overview-thumb { background: color-mix(in srgb, var(--color-primary) 45%, transparent); }
@media (min-width: 901px) {
  .code-editor :deep(.cm-scroller::-webkit-scrollbar) { width: 0; height: 6px; }
  .code-editor.wraps :deep(.cm-scroller) { scrollbar-width: none; }
}
@media (max-width: 900px) {
  .code-overview { display: none; }
}

/* Custom find/replace panel (createFindPanel). */
/* Overlay the editor instead of participating in its flex flow, so opening
   the panel does not push the document content down. */
.code-editor :deep(.cm-panels) {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 10;
  border: none;
  background: transparent;
  color: var(--color-text);
  pointer-events: none;
}
.code-editor :deep(.cm-panels-top) { border-bottom: none; }
.code-editor :deep(.cmx-find) {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: fit-content;
  max-width: calc(100% - 20px);
  margin: 10px 10px 4px auto;
  padding: 7px 8px;
  pointer-events: auto;
  animation: cmx-find-in 0.16s ease;
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 12px;
  background: rgba(var(--color-bg-card-rgb), 0.9);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 6px 24px rgba(15, 23, 42, 0.14), 0 1px 3px rgba(15, 23, 42, 0.08);
}
.code-editor :deep(.cmx-find-row) {
  display: flex;
  align-items: center;
  gap: 4px;
}
.code-editor :deep(.cmx-find-field) {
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
.code-editor :deep(.cmx-find-field:focus-within) {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px rgba(var(--color-primary-rgb), 0.16);
}
.code-editor :deep(.cmx-find-field svg) { flex-shrink: 0; }
.code-editor :deep(.cmx-find-field input) {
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
.code-editor :deep(.cmx-find-field input::placeholder) { color: var(--color-text-muted); }
.code-editor :deep(.cmx-find-toggle) {
  flex-shrink: 0;
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-muted);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease;
}
.code-editor :deep(.cmx-find-toggle:hover) { color: var(--color-text); background: var(--color-bg-muted); }
.code-editor :deep(.cmx-find-toggle.on) {
  background: rgba(var(--color-primary-rgb), 0.14);
  color: var(--color-primary);
}
.code-editor :deep(.cmx-find-btn) {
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
.code-editor :deep(.cmx-find-btn:hover) {
  background: rgba(var(--color-primary-rgb), 0.1);
  color: var(--color-primary);
}
.code-editor :deep(.cmx-find-btn.on) {
  background: rgba(var(--color-primary-rgb), 0.14);
  color: var(--color-primary);
}
.code-editor :deep(.cmx-find-btn.cmx-find-close:hover) {
  background: rgba(239, 68, 68, 0.1);
  color: var(--color-error);
}
.code-editor :deep(.cmx-find-replace-row .cmx-find-field input) { width: 170px; }
.code-editor :deep(.cmx-find-count) {
  flex-shrink: 0;
  padding: 0 2px;
  color: var(--color-text-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.code-editor :deep(.cmx-find-count.empty) { color: var(--color-error); }
.code-editor :deep(.cmx-goto .cmx-find-field input) { width: 230px; }
.code-editor :deep(.cmx-find-field.invalid) {
  border-color: var(--color-error);
  box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.14);
}
@keyframes cmx-find-in {
  from { opacity: 0; transform: translateY(-6px); }
  to { opacity: 1; transform: translateY(0); }
}
.code-editor :deep(.cm-searchMatch) {
  background: rgba(var(--color-primary-rgb), 0.22);
  border-radius: 3px;
}
.code-editor :deep(.cm-searchMatch-selected) {
  background: var(--color-warning);
  color: #18181b;
}

.latex-completion-menu {
  position: absolute;
  z-index: 30;
  width: min(360px, calc(100% - 16px));
  max-height: 260px;
  overflow: auto;
  padding: 5px;
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 10px;
  background: rgba(var(--color-bg-card-rgb), 0.96);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 8px 28px rgba(15, 23, 42, 0.18), 0 1px 4px rgba(15, 23, 42, 0.10);
}
.latex-completion-item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 14px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
  font: inherit;
}
.latex-completion-item:hover,
.latex-completion-item.active {
  background: rgba(var(--color-primary-rgb), 0.12);
}
.latex-completion-label {
  overflow: hidden;
  color: var(--color-primary);
  font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, monospace;
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.latex-completion-detail {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.latex-completion-label { flex: 0 0 auto; max-width: 60%; }
.symbol-picker {
  position: absolute;
  top: 10px;
  left: 50%;
  z-index: 31;
  display: flex;
  flex-direction: column;
  width: min(520px, calc(100% - 24px));
  max-height: min(60%, 460px);
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 10px;
  background: rgba(var(--color-bg-card-rgb), 0.97);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 10px 32px rgba(15, 23, 42, 0.2), 0 1px 4px rgba(15, 23, 42, 0.1);
  transform: translateX(-50%);
}
.symbol-picker-input {
  margin: 6px;
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  outline: none;
  background: var(--color-bg);
  color: var(--color-text);
  font: inherit;
  font-size: 13px;
}
.symbol-picker-input:focus { border-color: var(--color-primary); }
.symbol-picker-list { min-height: 0; overflow: auto; padding: 0 5px 5px; }
.symbol-picker-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.symbol-picker-item.active { background: rgba(var(--color-primary-rgb), 0.12); }
.symbol-kind {
  flex: 0 0 34px;
  color: var(--color-text-muted);
  font-size: 11px;
  text-align: center;
}
.symbol-kind.is-section { color: var(--color-primary); }
.symbol-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.symbol-line { flex: 0 0 auto; color: var(--color-text-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.symbol-picker-empty { padding: 10px; color: var(--color-text-muted); font-size: 12px; text-align: center; }
</style>
