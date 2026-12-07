import assert from 'node:assert/strict'
import test from 'node:test'
import {
  latexIndexFiles,
  mergeLatexSymbols,
  parseBibEntries,
  parseLatexIndexFile,
  parseLatexSource,
  shortBibAuthors,
  stripLatexComment,
} from './latex-project-index'

test('latex index: comments end at an unescaped percent', () => {
  assert.equal(stripLatexComment('a \\label{x} % \\label{y}'), 'a \\label{x} ')
  assert.equal(stripLatexComment('50\\% done \\label{z}'), '50\\% done \\label{z}')
})

test('latex index: labels, bibitems and macros from a source file', () => {
  const symbols = parseLatexSource([
    '\\section{Intro}\\label{sec:intro}',
    '% \\label{commented}',
    '\\begin{figure}\\caption{A}\\label{ fig:a }\\end{figure}',
    '\\newcommand{\\R}{\\mathbb{R}}',
    '\\newcommand\\norm[1]{\\lVert #1\\rVert}',
    '\\renewcommand*{\\vec}[2]{}',
    '\\DeclareMathOperator*{\\argmax}{arg\\,max}',
    '\\def\\eps{\\varepsilon}',
    '\\newenvironment{proofsketch}[1]{}{}',
    '\\newtheorem{conjecture}{Conjecture}',
    '\\bibitem[Smith(2020)]{smith2020} Smith.',
  ].join('\n'), 'main.tex')
  assert.deepEqual(symbols.labels, [
    { key: 'sec:intro', file: 'main.tex', line: 1 },
    { key: 'fig:a', file: 'main.tex', line: 3 },
  ])
  assert.deepEqual(symbols.citations, [{ key: 'smith2020', type: 'bibitem', file: 'main.tex' }])
  assert.deepEqual(symbols.macros.map(({ name, kind, args }) => [name, kind, args]), [
    ['R', 'command', 0],
    ['norm', 'command', 1],
    ['vec', 'command', 2],
    ['argmax', 'command', 0],
    ['eps', 'command', 0],
    ['proofsketch', 'environment', 1],
    ['conjecture', 'environment', 0],
  ])
})

test('latex index: BibTeX entries with nested braces, quotes and bare values', () => {
  const entries = parseBibEntries([
    '@string{jml = "J. Mach. Learn."}',
    '@Article{smith2020,',
    '  author = {Smith, John and Lee, Ann and Wu, Bo},',
    '  title = {A {Neural} Approach to \\emph{Everything}},',
    '  year = 2020,',
    '}',
    '@inproceedings{lee21, title="Short", author="Ann Lee and Others", date = {2021-05-01}}',
    '@comment{ ignored }',
    '@misc(paren-key, author = {{OpenAI}}, title = {Report (v2)})',
    '@book{bad key, title = {x}}',
  ].join('\n'), 'refs.bib')
  assert.deepEqual(entries, [
    { key: 'smith2020', type: 'article', file: 'refs.bib', title: 'A Neural Approach to Everything', author: 'Smith et al.', year: '2020' },
    { key: 'lee21', type: 'inproceedings', file: 'refs.bib', title: 'Short', author: 'Lee et al.', year: '2021' },
    { key: 'paren-key', type: 'misc', file: 'refs.bib', title: 'Report (v2)', author: 'OpenAI' },
  ])
})

test('latex index: short author lists', () => {
  assert.equal(shortBibAuthors('Smith, John'), 'Smith')
  assert.equal(shortBibAuthors('John Smith and Ann Lee'), 'Smith and Lee')
  assert.equal(shortBibAuthors('A and B and C'), 'A et al.')
  assert.equal(shortBibAuthors(''), '')
})

test('latex index: files under the root, merged without duplicates', () => {
  const files = latexIndexFiles([
    'paper/main.tex', 'paper/sections/intro.tex', 'paper/refs.bib', 'paper/macros.sty',
    'paper/fig.png', 'other/notes.tex', 'paperback/x.tex',
  ], 'paper')
  assert.deepEqual(files, ['paper/main.tex', 'paper/sections/intro.tex', 'paper/refs.bib', 'paper/macros.sty'])
  assert.deepEqual(latexIndexFiles(['a.tex', 'b/c.bib', 'd.txt'], ''), ['a.tex', 'b/c.bib'])

  const merged = mergeLatexSymbols([
    parseLatexIndexFile('paper/main.tex', '\\label{a}\\newcommand{\\R}{}'),
    parseLatexIndexFile('paper/intro.tex', '\\label{a}\\label{b}'),
    parseLatexIndexFile('paper/refs.bib', '@article{k1, title={T}}'),
  ])
  assert.deepEqual(merged.labels.map((item) => `${item.key}@${item.file}`), ['a@paper/main.tex', 'b@paper/intro.tex'])
  assert.deepEqual(merged.citations.map((item) => item.key), ['k1'])
  assert.deepEqual(merged.macros.map((item) => item.name), ['R'])
})
