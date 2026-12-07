// Compiler diagnostics shown in the editor: a tinted line, a coloured line
// number and a hover tooltip with the message. Markers follow edits until the
// next build replaces them.
import { RangeSet, StateEffect, StateField, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, hoverTooltip, lineNumberMarkers, type DecorationSet } from '@codemirror/view'

export type EditorDiagnosticSeverity = 'error' | 'warning' | 'info'

export interface EditorDiagnostic {
  /** 1-based line in the open document. */
  line: number
  severity: EditorDiagnosticSeverity
  message: string
}

export interface DiagnosticLine {
  line: number
  severity: EditorDiagnosticSeverity
  messages: string[]
}

const RANK: Record<EditorDiagnosticSeverity, number> = { error: 2, warning: 1, info: 0 }

/** One entry per line (worst severity first, messages de-duplicated), sorted by line. */
export function groupDiagnosticsByLine(diagnostics: readonly EditorDiagnostic[], lineCount: number): DiagnosticLine[] {
  const lines = new Map<number, DiagnosticLine>()
  for (const item of diagnostics) {
    if (!Number.isInteger(item.line) || item.line < 1 || item.line > lineCount) continue
    const entry = lines.get(item.line)
    if (!entry) {
      lines.set(item.line, { line: item.line, severity: item.severity, messages: [item.message] })
      continue
    }
    if (RANK[item.severity] > RANK[entry.severity]) entry.severity = item.severity
    if (!entry.messages.includes(item.message)) entry.messages.push(item.message)
  }
  return [...lines.values()].sort((a, b) => a.line - b.line)
}

class DiagnosticNumberMarker extends GutterMarker {
  constructor(readonly severity: EditorDiagnosticSeverity) {
    super()
    this.elementClass = `cmx-diagnostic-number is-${severity}`
  }

  eq(other: GutterMarker) {
    return other instanceof DiagnosticNumberMarker && other.severity === this.severity
  }
}

interface DiagnosticsState {
  /** Identity of the applied set (e.g. build + file); empty when none. */
  key: string
  /** Line decorations; each spec carries its DiagnosticLine as `diagnostic`. */
  lines: DecorationSet
  numbers: RangeSet<GutterMarker>
}

const EMPTY: DiagnosticsState = { key: '', lines: Decoration.none, numbers: RangeSet.empty }

export interface EditorDiagnosticSet {
  /**
   * Identity of this set. Re-applying the same key keeps the current markers,
   * whose positions have followed edits since they were first applied.
   */
  key: string
  items: readonly EditorDiagnostic[]
}

export const setEditorDiagnostics = StateEffect.define<EditorDiagnosticSet>()

function buildState(doc: Text, { key, items }: EditorDiagnosticSet): DiagnosticsState {
  const grouped = groupDiagnosticsByLine(items, doc.lines)
  if (!grouped.length) return { ...EMPTY, key }
  const lines = []
  const numbers = []
  for (const entry of grouped) {
    const from = doc.line(entry.line).from
    lines.push(Decoration.line({ class: `cmx-diagnostic-line is-${entry.severity}`, diagnostic: entry }).range(from))
    numbers.push(new DiagnosticNumberMarker(entry.severity).range(from))
  }
  return { key, lines: Decoration.set(lines), numbers: RangeSet.of(numbers) }
}

export const editorDiagnosticsField = StateField.define<DiagnosticsState>({
  create: () => EMPTY,
  update(value, tr) {
    let next = value
    if (tr.docChanged && value.lines.size) {
      next = { key: value.key, lines: value.lines.map(tr.changes), numbers: value.numbers.map(tr.changes) }
    }
    for (const effect of tr.effects) {
      if (effect.is(setEditorDiagnostics) && (effect.value.key !== next.key || !effect.value.key)) {
        next = buildState(tr.state.doc, effect.value)
      }
    }
    return next
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.lines),
    lineNumberMarkers.from(field, (value) => value.numbers),
  ],
})

/** Current diagnostic lines (positions follow edits since the last build). */
export function editorDiagnosticLines(state: EditorView['state']): Array<{ from: number; diagnostic: DiagnosticLine }> {
  const field = state.field(editorDiagnosticsField, false)
  if (!field) return []
  const result: Array<{ from: number; diagnostic: DiagnosticLine }> = []
  field.lines.between(0, state.doc.length, (from, _to, decoration) => {
    const diagnostic = decoration.spec.diagnostic as DiagnosticLine | undefined
    if (diagnostic) result.push({ from, diagnostic })
  })
  return result
}

const SEVERITY_LABEL: Record<EditorDiagnosticSeverity, string> = { error: '错误', warning: '警告', info: '信息' }

const diagnosticsHover = hoverTooltip((view, pos) => {
  const line = view.state.doc.lineAt(pos)
  const entry = editorDiagnosticLines(view.state).find((item) => item.from === line.from)
  if (!entry) return null
  return {
    pos: line.from,
    end: line.to,
    above: true,
    create: () => {
      const dom = document.createElement('div')
      dom.className = `cmx-diagnostic-tooltip is-${entry.diagnostic.severity}`
      for (const message of entry.diagnostic.messages) {
        const row = document.createElement('div')
        const kind = document.createElement('strong')
        kind.textContent = `${SEVERITY_LABEL[entry.diagnostic.severity]} `
        row.append(kind, message)
        dom.appendChild(row)
      }
      return { dom }
    },
  }
}, { hoverTime: 250 })

const diagnosticsTheme = EditorView.baseTheme({
  '.cmx-diagnostic-line.is-error': {
    backgroundColor: 'rgba(239, 68, 68, 0.08)',
    boxShadow: 'inset 2px 0 0 rgba(239, 68, 68, 0.75)',
  },
  '.cmx-diagnostic-line.is-warning': {
    backgroundColor: 'rgba(245, 158, 11, 0.08)',
    boxShadow: 'inset 2px 0 0 rgba(245, 158, 11, 0.75)',
  },
  '.cm-lineNumbers .cm-gutterElement.cmx-diagnostic-number.is-error': { color: 'var(--color-error, #ef4444)', fontWeight: '700' },
  '.cm-lineNumbers .cm-gutterElement.cmx-diagnostic-number.is-warning': { color: 'var(--color-warning, #f59e0b)', fontWeight: '700' },
  '.cm-tooltip.cm-tooltip-hover': {
    backgroundColor: 'var(--color-bg-card, #fff)',
    border: '1px solid var(--color-border, #ddd)',
    borderRadius: '8px',
    boxShadow: '0 4px 18px rgba(0, 0, 0, .15)',
  },
  '.cmx-diagnostic-tooltip': {
    maxWidth: 'min(520px, calc(100vw - 32px))',
    padding: '6px 10px',
    color: 'var(--color-text, #222)',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '12px',
    lineHeight: '1.5',
    whiteSpace: 'pre-wrap',
  },
  '.cmx-diagnostic-tooltip.is-error strong': { color: 'var(--color-error, #ef4444)' },
  '.cmx-diagnostic-tooltip.is-warning strong': { color: 'var(--color-warning, #f59e0b)' },
})

export const editorDiagnostics: Extension = [editorDiagnosticsField, diagnosticsHover, diagnosticsTheme]
