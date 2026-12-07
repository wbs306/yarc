// Section headings shown as landmarks on the editor's overview rail.
import { stripLatexComment } from './latex-project-index'

export interface OutlineSection {
  /** 1-based line number. */
  line: number
  /** 1 = top level, 2 = second level, 3 = deeper. */
  level: 1 | 2 | 3
}

const LATEX_LEVELS: Record<string, OutlineSection['level']> = {
  part: 1,
  chapter: 1,
  section: 1,
  subsection: 2,
  subsubsection: 3,
  paragraph: 3,
}

const MAX_SECTIONS = 400

function markdownSections(lines: Iterable<string>) {
  const sections: OutlineSection[] = []
  let fence: string | null = null
  let line = 0
  for (const text of lines) {
    line++
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(text)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null
      continue
    }
    if (fence) continue
    const heading = /^\s{0,3}(#{1,6})\s+\S/.exec(text)
    if (!heading) continue
    sections.push({ line, level: Math.min(3, heading[1].length) as OutlineSection['level'] })
    if (sections.length >= MAX_SECTIONS) break
  }
  return sections
}

function latexSections(lines: Iterable<string>) {
  const sections: OutlineSection[] = []
  let line = 0
  for (const text of lines) {
    line++
    const match = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*[[{]/.exec(text)
    if (!match) continue
    sections.push({ line, level: LATEX_LEVELS[match[1]] })
    if (sections.length >= MAX_SECTIONS) break
  }
  return sections
}

export function outlineSections(lines: Iterable<string>, language: string): OutlineSection[] {
  if (language === 'markdown') return markdownSections(lines)
  if (language === 'latex') return latexSections(lines)
  return []
}

// ── Symbols for "go to symbol" (Ctrl+Shift+O) ──

export type DocumentSymbolKind = 'section' | 'label' | 'figure' | 'table' | 'caption'

export interface DocumentSymbol {
  /** 1-based line number. */
  line: number
  kind: DocumentSymbolKind
  /** Sections: 1 = top level … 3; other kinds sit one level below the last section. */
  level: 1 | 2 | 3 | 4
  title: string
}

const MAX_SYMBOLS = 2000

/** Text of the brace group starting at `open` (unclosed groups run to the end of the line). */
function braceGroup(text: string, open: number) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue }
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** Readable title: drops simple commands' names and braces, collapses spaces. */
const plainTitle = (value: string) => value
  .replace(/\\[A-Za-z]+\*?\s*(?=\{)/g, '')
  .replace(/[{}]/g, '')
  .replace(/\s+/g, ' ')
  .trim()

function latexSymbols(lines: Iterable<string>) {
  const symbols: DocumentSymbol[] = []
  const floats: Array<'figure' | 'table'> = []
  let sectionLevel = 0
  let line = 0
  for (const raw of lines) {
    line++
    const text = stripLatexComment(raw)
    if (!text.includes('\\')) continue
    for (const match of text.matchAll(/\\(begin|end)\s*\{(figure|table)\*?\}/g)) {
      if (match[1] === 'begin') floats.push(match[2] as 'figure' | 'table')
      else floats.pop()
    }
    const section = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/.exec(text)
    if (section) {
      const level = LATEX_LEVELS[section[1]]
      sectionLevel = level
      symbols.push({ line, kind: 'section', level, title: plainTitle(braceGroup(text, section.index + section[0].length - 1)) || section[1] })
    }
    const inner = Math.min(4, sectionLevel + 1) as DocumentSymbol['level']
    const caption = /\\caption\s*(?:\[[^\]]*\])?\s*\{/.exec(text)
    if (caption) {
      const title = plainTitle(braceGroup(text, caption.index + caption[0].length - 1))
      symbols.push({ line, kind: floats[floats.length - 1] ?? 'caption', level: inner, title: title || '（无标题）' })
    }
    for (const label of text.matchAll(/\\label\s*\{([^{}]+)\}/g)) {
      symbols.push({ line, kind: 'label', level: inner, title: label[1].trim() })
    }
    if (symbols.length >= MAX_SYMBOLS) break
  }
  return symbols
}

function markdownSymbols(lines: Iterable<string>) {
  const all = [...lines]
  return markdownSections(all).map((section): DocumentSymbol => ({
    line: section.line,
    kind: 'section',
    level: section.level,
    title: all[section.line - 1].replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim(),
  }))
}

export function documentSymbols(lines: Iterable<string>, language: string): DocumentSymbol[] {
  if (language === 'markdown') return markdownSymbols(lines)
  if (language === 'latex') return latexSymbols(lines)
  return []
}
