// Boolean query syntax for the local paper library keyword search.
//
// Only uppercase AND / OR / NOT are operators, so ordinary titles such as
// "Detection and Tracking" keep their literal meaning. A query that contains
// neither an operator nor a double quote is not parsed at all; callers keep the
// legacy whole-string substring match for it.
//
// Within a boolean query, consecutive bare words form one contiguous term
// (matching the legacy behaviour), double quotes delimit a term explicitly, and
// any other adjacent operands are joined by an implicit AND. Precedence is
// NOT > AND > OR; parentheses group sub-expressions.

export type LocalSearchQueryNode =
  | { type: 'term'; value: string }
  | { type: 'and' | 'or'; left: LocalSearchQueryNode; right: LocalSearchQueryNode }
  | { type: 'not'; operand: LocalSearchQueryNode }

export class LocalSearchQueryError extends Error {
  readonly code = 'INVALID_SEARCH_QUERY'

  constructor(message: string) {
    super(message)
    this.name = 'LocalSearchQueryError'
  }
}

export const MAX_LOCAL_SEARCH_TERMS = 20
export const MAX_LOCAL_SEARCH_TOKENS = 100
export const MAX_LOCAL_SEARCH_DEPTH = 16

type Token =
  | { type: 'term'; value: string; quoted: boolean }
  | { type: 'op'; value: 'AND' | 'OR' | 'NOT' }
  | { type: 'lparen' }
  | { type: 'rparen' }

const OPERATORS = new Set(['AND', 'OR', 'NOT'])

const collapseWhitespace = (value: string) => value.replace(/\s+/g, ' ').trim()

function tokenize(query: string): Token[] {
  const tokens: Token[] = []
  let index = 0

  while (index < query.length) {
    const char = query[index]
    if (/\s/.test(char)) {
      index++
      continue
    }
    if (char === '(' || char === ')') {
      tokens.push({ type: char === '(' ? 'lparen' : 'rparen' })
      index++
      continue
    }
    if (char === '"') {
      const end = query.indexOf('"', index + 1)
      // An unclosed quote runs to the end of the query instead of failing.
      const raw = query.slice(index + 1, end === -1 ? query.length : end)
      const value = collapseWhitespace(raw)
      if (!value) throw new LocalSearchQueryError('引号内的检索词不能为空')
      tokens.push({ type: 'term', value, quoted: true })
      index = end === -1 ? query.length : end + 1
      continue
    }

    let end = index
    while (end < query.length && !/[\s()"]/.test(query[end])) end++
    const word = query.slice(index, end)
    index = end

    if (OPERATORS.has(word)) {
      tokens.push({ type: 'op', value: word as 'AND' | 'OR' | 'NOT' })
      continue
    }
    const previous = tokens.at(-1)
    if (previous?.type === 'term' && !previous.quoted) {
      previous.value = `${previous.value} ${word}`
    } else {
      tokens.push({ type: 'term', value: word, quoted: false })
    }
  }

  return tokens
}

const describeToken = (token: Token | undefined) => {
  if (!token) return '查询末尾'
  if (token.type === 'op') return `运算符 ${token.value}`
  if (token.type === 'lparen') return '左括号'
  if (token.type === 'rparen') return '右括号'
  return `"${token.value}"`
}

/**
 * Parse a boolean local-library query.
 *
 * Returns `null` when the query uses no boolean syntax (no uppercase
 * AND/OR/NOT and no double quote), so the caller can keep the legacy
 * whole-string match. Throws `LocalSearchQueryError` for malformed syntax.
 */
export function parseLocalBooleanQuery(query: string): LocalSearchQueryNode | null {
  const tokens = tokenize(query)
  const usesBooleanSyntax = query.includes('"') || tokens.some(token => token.type === 'op')
  if (!usesBooleanSyntax) return null
  if (tokens.length === 0) throw new LocalSearchQueryError('检索式为空')
  // Bounds recursion (e.g. long `NOT NOT ...` chains) and generated SQL size.
  if (tokens.length > MAX_LOCAL_SEARCH_TOKENS) {
    throw new LocalSearchQueryError(`检索式过长，最多 ${MAX_LOCAL_SEARCH_TOKENS} 个检索词、运算符和括号`)
  }

  const termCount = tokens.filter(token => token.type === 'term').length
  if (termCount > MAX_LOCAL_SEARCH_TERMS) {
    throw new LocalSearchQueryError(`检索式最多包含 ${MAX_LOCAL_SEARCH_TERMS} 个检索词`)
  }

  let position = 0
  const peek = (): Token | undefined => tokens[position]
  const isOperator = (token: Token | undefined, value: 'AND' | 'OR' | 'NOT') =>
    token?.type === 'op' && token.value === value
  const startsOperand = (token: Token | undefined) =>
    token?.type === 'term' || token?.type === 'lparen' || isOperator(token, 'NOT')

  const parseOr = (depth: number): LocalSearchQueryNode => {
    let node = parseAnd(depth)
    while (isOperator(peek(), 'OR')) {
      position++
      node = { type: 'or', left: node, right: parseAnd(depth) }
    }
    return node
  }

  const parseAnd = (depth: number): LocalSearchQueryNode => {
    let node = parseUnary(depth)
    for (;;) {
      const token = peek()
      if (isOperator(token, 'AND')) {
        position++
        node = { type: 'and', left: node, right: parseUnary(depth) }
      } else if (startsOperand(token)) {
        // Implicit AND, e.g. `"deep learning" radar` or `radar NOT lidar`.
        node = { type: 'and', left: node, right: parseUnary(depth) }
      } else {
        return node
      }
    }
  }

  const parseUnary = (depth: number): LocalSearchQueryNode => {
    if (isOperator(peek(), 'NOT')) {
      position++
      if (!startsOperand(peek())) {
        throw new LocalSearchQueryError(`NOT 后缺少检索词（遇到${describeToken(peek())}）`)
      }
      return { type: 'not', operand: parseUnary(depth) }
    }
    return parsePrimary(depth)
  }

  const parsePrimary = (depth: number): LocalSearchQueryNode => {
    const token = peek()
    if (token?.type === 'term') {
      position++
      return { type: 'term', value: token.value }
    }
    if (token?.type === 'lparen') {
      if (depth >= MAX_LOCAL_SEARCH_DEPTH) {
        throw new LocalSearchQueryError(`括号嵌套不能超过 ${MAX_LOCAL_SEARCH_DEPTH} 层`)
      }
      position++
      if (peek()?.type === 'rparen') throw new LocalSearchQueryError('括号内的检索式不能为空')
      const node = parseOr(depth + 1)
      if (peek()?.type !== 'rparen') throw new LocalSearchQueryError('缺少右括号')
      position++
      return node
    }
    const previous = tokens[position - 1]
    if (previous?.type === 'op') {
      throw new LocalSearchQueryError(`运算符 ${previous.value} 后缺少检索词（遇到${describeToken(token)}）`)
    }
    if (previous?.type === 'lparen') throw new LocalSearchQueryError('左括号后缺少检索词')
    if (!token) throw new LocalSearchQueryError('检索式不完整')
    throw new LocalSearchQueryError(`${describeToken(token)} 前缺少检索词`)
  }

  const root = parseOr(0)
  if (position < tokens.length) {
    const token = tokens[position]
    throw new LocalSearchQueryError(
      token.type === 'rparen' ? '多余的右括号' : `无法解析${describeToken(token)}`
    )
  }
  return root
}

/** Terms that must be present for a match (not under an odd number of NOTs). */
export function positiveLocalSearchTerms(node: LocalSearchQueryNode, negated = false): string[] {
  switch (node.type) {
    case 'term':
      return negated ? [] : [node.value]
    case 'not':
      return positiveLocalSearchTerms(node.operand, !negated)
    default:
      return [
        ...positiveLocalSearchTerms(node.left, negated),
        ...positiveLocalSearchTerms(node.right, negated),
      ]
  }
}
