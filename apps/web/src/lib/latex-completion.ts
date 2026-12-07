import type { LatexBibEntry, LatexLabelSymbol, LatexMacroSymbol } from './latex-project-index'

export type LatexCompletionKind = 'command' | 'environment' | 'package' | 'reference' | 'citation'

export interface LatexCompletionItem {
  label: string
  detail: string
  kind: LatexCompletionKind
  insert: string
  cursorOffset?: number
  /** Extra text matched by the filter (e.g. a citation's author and title). */
  search?: string
}

const LIST_ENVIRONMENTS = new Set(['itemize', 'enumerate', 'description'])

/**
 * Completes the name after `\begin{`, closes it and adds the matching \end;
 * lists start with their first \item. The caret lands on the inner line.
 */
function environmentItem(label: string, detail: string): LatexCompletionItem {
  const inner = LIST_ENVIRONMENTS.has(label) ? '  \\item ' : '  '
  return {
    label,
    detail,
    kind: 'environment',
    insert: `${label}}\n${inner}\n\\end{${label}}`,
    cursorOffset: label.length + 2 + inner.length,
  }
}

// Symbols without arguments: inserted as-is.
const symbol = (label: string, detail: string): LatexCompletionItem => ({
  label,
  detail,
  kind: 'command',
  insert: label,
  cursorOffset: label.length,
})

const command = (label: string, detail: string, insert = `${label}{}`, cursorOffset = label.length + 1): LatexCompletionItem => ({
  label,
  detail,
  kind: 'command',
  insert,
  cursorOffset,
})

export const LATEX_COMMANDS: LatexCompletionItem[] = [
  command('\\documentclass', '文档类型', '\\documentclass{}'),
  command('\\usepackage', '加载宏包', '\\usepackage{}'),
  command('\\begin', '开始环境', '\\begin{}'),
  command('\\end', '结束环境', '\\end{}'),
  command('\\title', '文档标题'),
  command('\\author', '作者'),
  command('\\date', '日期'),
  command('\\section', '一级标题'),
  command('\\subsection', '二级标题'),
  command('\\subsubsection', '三级标题'),
  command('\\paragraph', '段落标题'),
  command('\\chapter', '章节标题'),
  command('\\textbf', '粗体文本'),
  command('\\textit', '斜体文本'),
  command('\\emph', '强调文本'),
  command('\\underline', '下划线文本'),
  command('\\texttt', '等宽文本'),
  command('\\text', '数学模式中的文本'),
  command('\\footnote', '脚注'),
  command('\\label', '设置引用标签'),
  command('\\ref', '交叉引用'),
  command('\\eqref', '公式引用'),
  command('\\autoref', '带类型的引用 (hyperref)'),
  command('\\cref', '智能引用 (cleveref)'),
  command('\\Cref', '句首智能引用 (cleveref)'),
  command('\\nameref', '按标题引用'),
  command('\\pageref', '页码引用'),
  command('\\cite', '文献引用'),
  command('\\citep', '括号引用 (natbib)'),
  command('\\citet', '文本引用 (natbib)'),
  command('\\parencite', '括号文献引用'),
  command('\\textcite', '文本式文献引用'),
  command('\\autocite', '自动格式引用 (biblatex)'),
  command('\\nocite', '只列入参考文献'),
  command('\\caption', '图表标题'),
  command('\\textsc', '小型大写'),
  command('\\textsf', '无衬线文本'),
  command('\\textcolor', '彩色文本', '\\textcolor{}{}', 11),
  command('\\multicolumn', '跨列单元格', '\\multicolumn{}{}{}', 13),
  command('\\multirow', '跨行单元格', '\\multirow{}{*}{}', 10),
  command('\\vspace', '纵向间距'),
  command('\\hspace', '横向间距'),
  command('\\bibliographystyle', '参考文献样式'),
  command('\\mathbb', '黑板粗体'),
  command('\\mathbf', '数学粗体'),
  command('\\mathcal', '花体'),
  command('\\mathrm', '数学正体'),
  command('\\boldsymbol', '粗体符号'),
  command('\\operatorname', '算子名'),
  command('\\hat', '尖帽'),
  command('\\bar', '横线'),
  command('\\tilde', '波浪线'),
  command('\\vec', '向量箭头'),
  command('\\overline', '上划线'),
  command('\\bibliography', 'BibTeX 文献库'),
  command('\\addbibresource', 'BibLaTeX 文献库'),
  command('\\printbibliography', '输出参考文献', '\\printbibliography ', 17),
  command('\\input', '插入源文件'),
  command('\\include', '插入章节文件'),
  command('\\includegraphics', '插入图片', '\\includegraphics{}'),
  command('\\url', 'URL'),
  command('\\href', '超链接', '\\href{}{}', 6),
  command('\\frac', '分数', '\\frac{}{}', 6),
  command('\\dfrac', '展示分数', '\\dfrac{}{}', 7),
  command('\\tfrac', '行内分数', '\\tfrac{}{}', 7),
  command('\\sqrt', '平方根'),
  command('\\sum', '求和符号', '\\sum_{i=1}^{n} ', 14),
  command('\\prod', '连乘符号', '\\prod_{i=1}^{n} ', 15),
  command('\\lim', '极限', '\\lim_{x\\to} ', 12),
  command('\\left', '自动调整左定界符', '\\left(  \\right)', 7),
  command('\\right', '自动调整右定界符', '\\right'),
  command('\\maketitle', '生成标题', '\\maketitle ', 11),
  command('\\tableofcontents', '生成目录', '\\tableofcontents ', 17),
  command('\\item', '列表项', '\\item ', 6),
  command('\\newcommand', '定义新命令', '\\newcommand{\\name}[1]{}', 13),
  symbol('\\centering', '居中'),
  symbol('\\appendix', '附录'),
  symbol('\\noindent', '取消缩进'),
  symbol('\\newpage', '换页'),
  symbol('\\clearpage', '清页（输出浮动体）'),
  symbol('\\hline', '表格横线'),
  symbol('\\toprule', '三线表顶线'),
  symbol('\\midrule', '三线表中线'),
  symbol('\\bottomrule', '三线表底线'),
  symbol('\\linewidth', '当前行宽'),
  symbol('\\textwidth', '正文宽度'),
  symbol('\\columnwidth', '栏宽'),
  ...([
    ['partial', '偏导'], ['nabla', '梯度'], ['infty', '无穷'], ['cdot', '点乘'], ['cdots', '居中省略号'],
    ['ldots', '省略号'], ['times', '乘号'], ['leq', '≤'], ['geq', '≥'], ['neq', '≠'], ['approx', '≈'],
    ['equiv', '≡'], ['sim', '∼'], ['propto', '∝'], ['in', '∈'], ['notin', '∉'], ['subset', '⊂'],
    ['subseteq', '⊆'], ['cup', '∪'], ['cap', '∩'], ['forall', '∀'], ['exists', '∃'], ['to', '→'],
    ['rightarrow', '→'], ['Rightarrow', '⇒'], ['leftarrow', '←'], ['Leftrightarrow', '⇔'], ['mapsto', '↦'],
    ['int', '积分'], ['iint', '二重积分'], ['oint', '环路积分'], ['min', 'min'], ['max', 'max'],
    ['arg', 'arg'], ['log', 'log'], ['exp', 'exp'], ['sin', 'sin'], ['cos', 'cos'],
    ['alpha', 'α'], ['beta', 'β'], ['gamma', 'γ'], ['delta', 'δ'], ['epsilon', 'ϵ'], ['varepsilon', 'ε'],
    ['zeta', 'ζ'], ['eta', 'η'], ['theta', 'θ'], ['lambda', 'λ'], ['mu', 'μ'], ['nu', 'ν'], ['xi', 'ξ'],
    ['pi', 'π'], ['rho', 'ρ'], ['sigma', 'σ'], ['tau', 'τ'], ['phi', 'ϕ'], ['varphi', 'φ'], ['chi', 'χ'],
    ['psi', 'ψ'], ['omega', 'ω'], ['Gamma', 'Γ'], ['Delta', 'Δ'], ['Theta', 'Θ'], ['Lambda', 'Λ'],
    ['Sigma', 'Σ'], ['Phi', 'Φ'], ['Psi', 'Ψ'], ['Omega', 'Ω'],
  ] as const).map(([name, detail]) => symbol(`\\${name}`, `数学 ${detail}`)),
]

export const LATEX_ENVIRONMENTS: LatexCompletionItem[] = [
  'document',
  'abstract',
  'itemize',
  'enumerate',
  'description',
  'figure',
  'table',
  'tabular',
  'tabularx',
  'equation',
  'equation*',
  'align',
  'align*',
  'alignat',
  'gather',
  'gather*',
  'multline',
  'theorem',
  'lemma',
  'proof',
  'quote',
  'quotation',
  'verbatim',
  'center',
  'flushleft',
  'flushright',
  'minipage',
  'frame',
].map((label) => environmentItem(label, '环境'))

const packageNames = [
  ['amsmath', '数学公式'],
  ['amssymb', '数学符号'],
  ['mathtools', '扩展数学公式'],
  ['graphicx', '图片'],
  ['booktabs', '三线表'],
  ['array', '表格扩展'],
  ['tabularx', '自适应表格'],
  ['multirow', '跨行表格'],
  ['xcolor', '颜色'],
  ['geometry', '页面布局'],
  ['float', '浮动体位置'],
  ['caption', '标题格式'],
  ['subcaption', '子图/子表'],
  ['hyperref', '超链接'],
  ['cleveref', '智能交叉引用'],
  ['url', 'URL'],
  ['xurl', '可断行 URL'],
  ['biblatex', '现代文献引用'],
  ['natbib', '文献引用'],
  ['ctex', '中文排版'],
  ['fontspec', '字体设置'],
  ['xeCJK', '中日韩字体'],
  ['listings', '代码列表'],
  ['algorithm', '算法浮动体'],
  ['algpseudocode', '算法伪代码'],
  ['tikz', '绘图'],
  ['pgfplots', '数据绘图'],
  ['siunitx', '科学计量'],
]

export const LATEX_PACKAGES: LatexCompletionItem[] = packageNames.map(([label, detail]) => ({
  label,
  detail,
  kind: 'package' as const,
  insert: label,
}))

/**
 * Matches in order: the exact label, case-sensitive prefix, any-case prefix,
 * then any other match of the label or search text. Stable within each group.
 */
export const filterLatexCompletionItems = (items: readonly LatexCompletionItem[], query: string) => {
  const normalized = query.toLowerCase()
  if (!normalized) return [...items]
  const groups: LatexCompletionItem[][] = [[], [], [], []]
  for (const item of items) {
    const bare = item.label.replace(/^\\/, '')
    const lower = bare.toLowerCase()
    if (bare === query) groups[0].push(item)
    else if (bare.startsWith(query)) groups[1].push(item)
    else if (lower.startsWith(normalized)) groups[2].push(item)
    else if (lower.includes(normalized) || item.search?.toLowerCase().includes(normalized)) groups[3].push(item)
  }
  return groups.flat()
}

// ── Items from the document and the rest of the project ──

export function labelCompletionItems(labels: readonly LatexLabelSymbol[], currentFile = false): LatexCompletionItem[] {
  return labels.map((label) => ({
    label: label.key,
    detail: currentFile ? `当前文件 第 ${label.line} 行` : `${label.file}:${label.line}`,
    kind: 'reference',
    insert: label.key,
  }))
}

export function citationCompletionItems(entries: readonly LatexBibEntry[]): LatexCompletionItem[] {
  return entries.map((entry) => {
    const byline = [entry.author, entry.year].filter(Boolean).join(' ')
    const detail = [byline, entry.title].filter(Boolean).join(' · ') || entry.file
    return {
      label: entry.key,
      detail,
      kind: 'citation',
      insert: entry.key,
      search: [entry.key, entry.author, entry.year, entry.title].filter(Boolean).join(' '),
    }
  })
}

/** User-defined commands insert their argument braces; environments their \end. */
export function macroCompletionItems(macros: readonly LatexMacroSymbol[], kind: LatexMacroSymbol['kind']): LatexCompletionItem[] {
  return macros.filter((macro) => macro.kind === kind).map((macro) => {
    const detail = macro.file ? `自定义 · ${macro.file}` : '自定义'
    if (kind === 'environment') return environmentItem(macro.name, detail)
    const label = `\\${macro.name}`
    return macro.args > 0
      ? { label, detail, kind: 'command' as const, insert: `${label}${'{}'.repeat(macro.args)}`, cursorOffset: label.length + 1 }
      : { ...symbol(label, detail) }
  })
}

/** Items in `extra` whose label is not in `base` yet, appended to it. */
export function withExtraCompletionItems(base: readonly LatexCompletionItem[], extra: readonly LatexCompletionItem[]) {
  const seen = new Set(base.map((item) => item.label))
  const result = [...base]
  for (const item of extra) {
    if (seen.has(item.label)) continue
    seen.add(item.label)
    result.push(item)
  }
  return result
}
