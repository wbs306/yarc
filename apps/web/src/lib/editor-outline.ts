// Section headings shown as landmarks on the editor's overview rail.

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
