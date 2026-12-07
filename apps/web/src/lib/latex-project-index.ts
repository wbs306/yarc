// Symbols of a LaTeX document spread over several files: labels and macros from
// .tex/.sty sources, citation keys from .bib files and \bibitem. Pure parsing;
// loading the files is up to the caller.

export interface LatexLabelSymbol {
  key: string
  file: string
  /** 1-based. */
  line: number
}

export interface LatexBibEntry {
  key: string
  /** Entry type (article, inproceedings, …) or "bibitem". */
  type: string
  file: string
  title?: string
  /** Short author list: "Smith", "Smith and Lee", "Smith et al.". */
  author?: string
  year?: string
}

export interface LatexMacroSymbol {
  name: string
  kind: 'command' | 'environment'
  /** Number of mandatory arguments (0 when unknown). */
  args: number
  file: string
}

export interface LatexFileSymbols {
  labels: LatexLabelSymbol[]
  citations: LatexBibEntry[]
  macros: LatexMacroSymbol[]
}

export const LATEX_INDEX_EXTENSIONS = ['.tex', '.bib', '.sty'] as const

const MAX_PER_FILE = 5000

/** The line without its comment (an unescaped %). */
export function stripLatexComment(line: string) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue }
    if (line[i] === '%') return line.slice(0, i)
  }
  return line
}

const MACRO_PATTERNS: Array<{ pattern: RegExp; kind: LatexMacroSymbol['kind'] }> = [
  // \newcommand{\foo}[2]{…}, \newcommand\foo{…}, \renewcommand*, \providecommand
  { pattern: /\\(?:re)?(?:new|provide)command\*?\s*\{?\s*\\([A-Za-z@]+)\s*\}?\s*(?:\[(\d)\])?/g, kind: 'command' },
  { pattern: /\\DeclareMathOperator\*?\s*\{?\s*\\([A-Za-z@]+)/g, kind: 'command' },
  { pattern: /\\(?:DeclareRobustCommand|NewDocumentCommand|RenewDocumentCommand)\*?\s*\{?\s*\\([A-Za-z@]+)/g, kind: 'command' },
  { pattern: /\\[gex]?def\s*\\([A-Za-z@]+)/g, kind: 'command' },
  { pattern: /\\(?:re)?newenvironment\*?\s*\{([A-Za-z*]+)\}\s*(?:\[(\d)\])?/g, kind: 'environment' },
  { pattern: /\\newtheorem\*?\s*\{([A-Za-z*]+)\}/g, kind: 'environment' },
]

/** Labels, macros and \bibitem keys of one .tex/.sty source. */
export function parseLatexSource(text: string, file: string): LatexFileSymbols {
  const labels: LatexLabelSymbol[] = []
  const citations: LatexBibEntry[] = []
  const macros: LatexMacroSymbol[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = stripLatexComment(lines[index])
    if (!line.includes('\\')) continue
    for (const match of line.matchAll(/\\label\s*\{([^{}]+)\}/g)) {
      const key = match[1].trim()
      if (key && labels.length < MAX_PER_FILE) labels.push({ key, file, line: index + 1 })
    }
    for (const match of line.matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/g)) {
      const key = match[1].trim()
      if (key && citations.length < MAX_PER_FILE) citations.push({ key, type: 'bibitem', file })
    }
    for (const { pattern, kind } of MACRO_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        if (macros.length >= MAX_PER_FILE) break
        macros.push({ name: match[1], kind, args: match[2] ? Number(match[2]) : 0, file })
      }
    }
  }
  return { labels, citations, macros }
}

/** Index just past the group that opens at `open` ({…} or (…)), or -1. */
function groupEnd(text: string, open: number) {
  const close = text[open] === '(' ? ')' : '}'
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') { i++; continue }
    if (char === '{' || char === text[open]) depth++
    else if (char === '}' || char === close) {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** Field values of a BibTeX entry body (lower-case names, braces kept). */
function bibFields(body: string) {
  const fields = new Map<string, string>()
  const pattern = /([A-Za-z][\w-]*)\s*=\s*/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(body))) {
    const start = pattern.lastIndex
    let value = ''
    let end = start
    if (body[start] === '{') {
      end = groupEnd(body, start)
      if (end < 0) break
      value = body.slice(start + 1, end - 1)
    } else if (body[start] === '"') {
      end = body.indexOf('"', start + 1)
      if (end < 0) break
      value = body.slice(start + 1, end)
      end += 1
    } else {
      const bare = /^[^,}\s]+/.exec(body.slice(start))
      value = bare?.[0] ?? ''
      end = start + value.length
    }
    fields.set(match[1].toLowerCase(), value)
    pattern.lastIndex = end
  }
  return fields
}

/** Plain text for display: drops braces, simple commands and extra spaces. */
function plainBibText(value: string) {
  return value
    .replace(/\\[A-Za-z]+\s*(?=\{)/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "Smith", "Smith and Lee" or "Smith et al." from a BibTeX author field. */
export function shortBibAuthors(value: string) {
  const authors = value.split(/\s+and\s+/i).map((name) => plainBibText(name)).filter(Boolean)
  if (!authors.length) return ''
  const surname = (name: string) => {
    if (name.includes(',')) return name.split(',')[0].trim()
    const parts = name.split(' ')
    return parts[parts.length - 1]
  }
  if (authors.length === 1) return surname(authors[0])
  if (authors.length === 2 && authors[1].toLowerCase() !== 'others') return `${surname(authors[0])} and ${surname(authors[1])}`
  return `${surname(authors[0])} et al.`
}

const NON_ENTRIES = new Set(['string', 'comment', 'preamble'])

/** Entries of a .bib file with the fields shown in completion. */
export function parseBibEntries(text: string, file: string): LatexBibEntry[] {
  const entries: LatexBibEntry[] = []
  const head = /@([A-Za-z]+)\s*([{(])/g
  let match: RegExpExecArray | null
  while ((match = head.exec(text)) && entries.length < MAX_PER_FILE) {
    const type = match[1].toLowerCase()
    const open = match.index + match[0].length - 1
    const end = groupEnd(text, open)
    if (end < 0) break
    head.lastIndex = end
    if (NON_ENTRIES.has(type)) continue
    const body = text.slice(open + 1, end - 1)
    const comma = body.indexOf(',')
    const key = (comma < 0 ? body : body.slice(0, comma)).trim()
    if (!key || /\s/.test(key)) continue
    const fields = bibFields(comma < 0 ? '' : body.slice(comma + 1))
    const title = plainBibText(fields.get('title') ?? '')
    const author = shortBibAuthors(fields.get('author') ?? fields.get('editor') ?? '')
    const year = plainBibText(fields.get('year') ?? fields.get('date') ?? '').slice(0, 4)
    entries.push({
      key,
      type,
      file,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(year ? { year } : {}),
    })
  }
  return entries
}

/** Symbols of any indexed file type. */
export function parseLatexIndexFile(path: string, text: string): LatexFileSymbols {
  if (path.toLowerCase().endsWith('.bib')) return { labels: [], citations: parseBibEntries(text, path), macros: [] }
  return parseLatexSource(text, path)
}

/** Indexed files under `root` ('' = workspace root), as many as `limit`. */
export function latexIndexFiles(paths: readonly string[], root: string, limit = 300) {
  const prefix = root ? `${root.replace(/\/+$/, '')}/` : ''
  return paths
    .filter((path) => path.startsWith(prefix) && LATEX_INDEX_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext)))
    .slice(0, limit)
}

/** All files' symbols merged, without duplicates (first occurrence wins). */
export function mergeLatexSymbols(files: Iterable<LatexFileSymbols>): LatexFileSymbols {
  const labels = new Map<string, LatexLabelSymbol>()
  const citations = new Map<string, LatexBibEntry>()
  const macros = new Map<string, LatexMacroSymbol>()
  for (const symbols of files) {
    for (const label of symbols.labels) if (!labels.has(label.key)) labels.set(label.key, label)
    for (const entry of symbols.citations) if (!citations.has(entry.key)) citations.set(entry.key, entry)
    for (const macro of symbols.macros) {
      const id = `${macro.kind}:${macro.name}`
      if (!macros.has(id)) macros.set(id, macro)
    }
  }
  return { labels: [...labels.values()], citations: [...citations.values()], macros: [...macros.values()] }
}
