import { EditorSelection, Prec, type EditorState, type StateCommand } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { toggleLineComment } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { stripLatexComment } from './latex-project-index'

// Keep the contents selected so typing replaces them; empty selections leave
// the caret inside the braces. changeByRange also handles multiple cursors.
export function wrapLatexCommand(command: string): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const open = `\\${command}{`
    dispatch(state.update({
      ...state.changeByRange(range => ({
        changes: [
          { from: range.from, insert: open },
          { from: range.to, insert: '}' },
        ],
        range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
      })),
      scrollIntoView: true,
      userEvent: 'input.format',
    }))
    return true
  }
}

const LIST_ENVIRONMENTS = new Set(['itemize', 'enumerate', 'description'])
const leadingSpace = (text: string) => /^[ \t]*/.exec(text)?.[0] ?? ''

/** A single empty cursor, or null. */
function soleCursor(state: EditorState) {
  if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return null
  return state.selection.main.head
}

/**
 * Whether the environment opened on `line` already has its \end: an unmatched
 * \end{name} further down that is indented at least as deeply. A shallower one
 * belongs to an enclosing environment of the same name.
 */
function environmentClosed(state: EditorState, line: number, name: string, indent: string) {
  const last = Math.min(state.doc.lines, line + 5000)
  let depth = 0
  for (let n = line + 1; n <= last; n++) {
    const text = state.doc.line(n).text
    for (const match of stripLatexComment(text).matchAll(/\\(begin|end)\s*\{([^}]*)\}/g)) {
      if (match[2] !== name) continue
      if (match[1] === 'begin') depth++
      else if (depth > 0) depth--
      else return leadingSpace(text).length >= indent.length
    }
  }
  return false
}

/** Enter at the end of `\begin{env}…`: add the matching \end (lists start with an \item). */
export const closeLatexEnvironment: StateCommand = ({ state, dispatch }) => {
  const head = soleCursor(state)
  if (head === null) return false
  const line = state.doc.lineAt(head)
  const before = line.text.slice(0, head - line.from)
  if (line.text.slice(head - line.from).trim() || stripLatexComment(before) !== before) return false
  const match = /\\begin\s*\{([A-Za-z][\w*:-]*)\}(?:\s*(?:\[[^\]]*\]|\{[^{}]*\}))*\s*$/.exec(before)
  if (!match) return false
  const name = match[1]
  const indent = leadingSpace(line.text)
  if (environmentClosed(state, line.number, name, indent)) return false
  const inner = `${indent}${state.facet(indentUnit)}${LIST_ENVIRONMENTS.has(name) ? '\\item ' : ''}`
  dispatch(state.update({
    changes: { from: head, to: line.to, insert: `\n${inner}\n${indent}\\end{${name}}` },
    selection: EditorSelection.cursor(head + 1 + inner.length),
    scrollIntoView: true,
    userEvent: 'input',
  }))
  return true
}

/**
 * Enter on an `\item` line starts the next item; on an empty item it removes
 * the `\item` and steps out one indent level, ready for `\end{…}`.
 */
export const continueLatexItem: StateCommand = ({ state, dispatch }) => {
  const head = soleCursor(state)
  if (head === null) return false
  const line = state.doc.lineAt(head)
  const match = /^([ \t]*)\\item\b(\[[^\]]*\])?[ \t]*/.exec(line.text)
  if (!match) return false
  const indent = match[1]
  // The caret must be past "\item[…]"; inside it Enter behaves normally.
  if (head - line.from < indent.length + '\\item'.length + (match[2]?.length ?? 0)) return false
  if (!line.text.slice(match[0].length).trim()) {
    const unit = state.facet(indentUnit)
    const outer = indent.endsWith(unit) ? indent.slice(0, -unit.length) : indent
    dispatch(state.update({
      changes: { from: line.from, to: line.to, insert: outer },
      selection: EditorSelection.cursor(line.from + outer.length),
      userEvent: 'delete',
    }))
    return true
  }
  const insert = `\n${indent}\\item `
  dispatch(state.update({
    changes: { from: head, insert },
    selection: EditorSelection.cursor(head + insert.length),
    scrollIntoView: true,
    userEvent: 'input',
  }))
  return true
}

export const latexKeymap = Prec.high(keymap.of([
  { key: 'Mod-b', run: wrapLatexCommand('textbf'), preventDefault: true },
  { key: 'Mod-i', run: wrapLatexCommand('textit'), preventDefault: true },
  { key: 'Mod-u', run: wrapLatexCommand('underline'), preventDefault: true },
  { key: 'Mod-/', run: toggleLineComment, preventDefault: true },
  { key: 'Enter', run: (target) => closeLatexEnvironment(target) || continueLatexItem(target) },
]))
