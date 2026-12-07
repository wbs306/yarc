import type { Text } from '@codemirror/state'

/**
 * Resolve a "go to line" query to a document position, or null when invalid.
 * Accepts `120`, `120:8` (line:column), `+5` / `-5` (relative to the current
 * line) and `50%` (share of the document), matching CodeMirror's gotoLine.
 */
export function resolveGotoLine(query: string, doc: Text, currentLine: number): number | null {
  const match = /^\s*([+-])?(\d+)?(?::(\d+))?(%)?\s*$/.exec(query)
  if (!match || (!match[2] && !match[3])) return null
  const [, sign, lineText, columnText, percent] = match
  let line = lineText ? Number(lineText) : currentLine
  if (lineText && percent) {
    let share = line / 100
    if (sign) share = share * (sign === '-' ? -1 : 1) + currentLine / doc.lines
    line = Math.round(doc.lines * share)
  } else if (lineText && sign) {
    line = currentLine + (sign === '-' ? -line : line)
  }
  const target = doc.line(Math.max(1, Math.min(doc.lines, line)))
  const column = columnText ? Math.max(1, Number(columnText)) : 1
  return target.from + Math.min(column - 1, target.length)
}
