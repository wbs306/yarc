import assert from 'node:assert/strict'
import { describe, it, test, type TestContext } from 'node:test'
import { prisma } from '@yarc/db'
import {
  LocalSearchQueryError,
  MAX_LOCAL_SEARCH_DEPTH,
  MAX_LOCAL_SEARCH_TERMS,
  parseLocalBooleanQuery,
  positiveLocalSearchTerms,
  type LocalSearchQueryNode,
} from './local-search-query.js'
import { searchService } from './search.service.js'

const term = (value: string): LocalSearchQueryNode => ({ type: 'term', value })
const and = (left: LocalSearchQueryNode, right: LocalSearchQueryNode): LocalSearchQueryNode => ({ type: 'and', left, right })
const or = (left: LocalSearchQueryNode, right: LocalSearchQueryNode): LocalSearchQueryNode => ({ type: 'or', left, right })
const not = (operand: LocalSearchQueryNode): LocalSearchQueryNode => ({ type: 'not', operand })

const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim()

describe('parseLocalBooleanQuery', () => {
  it('leaves queries without operators or quotes to the legacy substring match', () => {
    for (const query of ['deep learning', 'Detection and Tracking', 'radar or lidar', 'YOLO (v8)', 'Not All Tokens']) {
      assert.equal(parseLocalBooleanQuery(query), null, query)
    }
  })

  it('keeps consecutive bare words as one contiguous term', () => {
    assert.deepEqual(
      parseLocalBooleanQuery('graph neural network AND traffic forecasting'),
      and(term('graph neural network'), term('traffic forecasting')),
    )
  })

  it('applies NOT > AND > OR precedence and honours parentheses', () => {
    assert.deepEqual(parseLocalBooleanQuery('a OR b AND c'), or(term('a'), and(term('b'), term('c'))))
    assert.deepEqual(parseLocalBooleanQuery('(a OR b) AND c'), and(or(term('a'), term('b')), term('c')))
    assert.deepEqual(parseLocalBooleanQuery('a AND NOT b OR c'), or(and(term('a'), not(term('b'))), term('c')))
  })

  it('treats NOT between operands and other adjacent operands as an implicit AND', () => {
    assert.deepEqual(parseLocalBooleanQuery('radar NOT lidar'), and(term('radar'), not(term('lidar'))))
    assert.deepEqual(parseLocalBooleanQuery('"deep learning" radar'), and(term('deep learning'), term('radar')))
    assert.deepEqual(parseLocalBooleanQuery('radar (a OR b)'), and(term('radar'), or(term('a'), term('b'))))
    assert.deepEqual(parseLocalBooleanQuery('radar AND x (a OR b)'), and(and(term('radar'), term('x')), or(term('a'), term('b'))))
    assert.deepEqual(parseLocalBooleanQuery('NOT survey'), not(term('survey')))
  })

  it('parses quoted phrases literally, including operator words and unclosed quotes', () => {
    assert.deepEqual(parseLocalBooleanQuery('"deep   learning"'), term('deep learning'))
    assert.deepEqual(parseLocalBooleanQuery('"Detection AND Tracking" OR radar'), or(term('Detection AND Tracking'), term('radar')))
    assert.deepEqual(parseLocalBooleanQuery('radar AND "object detection'), and(term('radar'), term('object detection')))
  })

  it('rejects malformed expressions with a typed error', () => {
    const malformed = ['radar AND', 'AND radar', 'radar OR OR lidar', '(radar OR lidar', 'radar OR lidar)', 'radar AND ()', 'NOT', 'radar AND ""', 'radar AND (']
    for (const query of malformed) {
      assert.throws(() => parseLocalBooleanQuery(query), LocalSearchQueryError, query)
    }
  })

  it('bounds the number of terms, tokens, and nesting depth', () => {
    const terms = Array.from({ length: MAX_LOCAL_SEARCH_TERMS + 1 }, (_, index) => `t${index}`)
    assert.throws(() => parseLocalBooleanQuery(terms.join(' OR ')), LocalSearchQueryError)
    assert.throws(() => parseLocalBooleanQuery(`${'NOT '.repeat(200)}radar`), LocalSearchQueryError)
    const nested = `${'('.repeat(MAX_LOCAL_SEARCH_DEPTH + 1)}radar${')'.repeat(MAX_LOCAL_SEARCH_DEPTH + 1)} AND lidar`
    assert.throws(() => parseLocalBooleanQuery(nested), LocalSearchQueryError)
  })

  it('lists only terms that are required for a match', () => {
    const node = parseLocalBooleanQuery('a AND NOT (b OR NOT c)')
    assert.ok(node)
    assert.deepEqual(positiveLocalSearchTerms(node), ['a', 'c'])
  })
})

type RawCall = { sql: string; values: unknown[] }
type RawQuery = (sql: string, ...values: unknown[]) => Promise<unknown>

// PrismaClient is a Proxy whose methods are not real own properties, so
// t.mock.method() cannot wrap them; assign a stub and restore it after the test.
const stubRawQuery = (t: TestContext, implementation: RawQuery) => {
  const client = prisma as unknown as { $queryRawUnsafe: RawQuery }
  const original = client.$queryRawUnsafe
  client.$queryRawUnsafe = implementation
  t.after(() => { client.$queryRawUnsafe = original })
}

const captureRawQueries = (t: TestContext) => {
  const calls: RawCall[] = []
  stubRawQuery(t, async (sql, ...values) => {
    calls.push({ sql, values })
    return []
  })
  return calls
}

test('plain local keyword queries keep the legacy whole-string clauses', async t => {
  const calls = captureRawQueries(t)
  await searchService.searchLocalKeyword('deep learning', 'title', 10, 0)
  assert.equal(calls.length, 1)
  assert.match(squash(calls[0].sql), /WHERE p\.title ILIKE \$1 ORDER BY/)
  assert.deepEqual(calls[0].values, ['%deep learning%', 10, 0])
})

test('boolean local keyword queries compile to grouped, NULL-safe SQL', async t => {
  const calls = captureRawQueries(t)
  await searchService.searchLocalKeyword('(radar OR lidar) AND NOT survey', 'title', 10, 20, 'paper-id')
  const sql = squash(calls[0].sql)
  assert.match(
    sql,
    /WHERE \(\(\(COALESCE\(\(p\.title ILIKE \$1\), false\) OR COALESCE\(\(p\.title ILIKE \$2\), false\)\) AND \(NOT COALESCE\(\(p\.title ILIKE \$3\), false\)\)\)\) AND p\.id = \$4::uuid ORDER BY/,
  )
  assert.deepEqual(calls[0].values, ['%radar%', '%lidar%', '%survey%', 'paper-id', 10, 20])
})

test('boolean terms are matched across all selected fields', async t => {
  const calls = captureRawQueries(t)
  await searchService.searchLocalKeyword('graph AND 2024', 'all', 10, 0)
  const sql = squash(calls[0].sql)
  // Each term gets its own title/author/abstract/chunk/journal disjunction.
  assert.equal(sql.match(/COALESCE\(\(p\.title ILIKE/g)?.length, 2)
  assert.equal(sql.match(/FROM paper_chunks pc/g)?.length, 2)
  assert.match(sql, /p\.year = \$\d+/)
  assert.ok(calls[0].values.includes(2024))
})

test('snippet lookup only highlights required terms', async t => {
  const calls: RawCall[] = []
  stubRawQuery(t, async (sql, ...values) => {
    calls.push({ sql, values })
    return calls.length === 1 ? [{ id: 'p1', title: 'Radar perception', authors: [], __total: 1 }] : []
  })
  const result = await searchService.searchLocalKeyword('radar NOT lidar', 'all', 10, 0)
  assert.equal(calls.length, 2)
  assert.match(squash(calls[1].sql), /ILIKE ANY\(\$2::text\[\]\)/)
  assert.deepEqual(calls[1].values, [['p1'], ['%radar%']])
  assert.equal(result.papers[0]?.similarity, 1)
})

test('hybrid search skips the vector branch for boolean queries and rejects bad syntax early', async t => {
  const vector = t.mock.method(searchService, 'searchLocalVector', async () => {
    throw new Error('vector branch must not run for boolean queries')
  })
  const calls = captureRawQueries(t)
  await searchService.searchLocalHybrid('radar AND lidar', 'all', 10, 0)
  assert.equal(vector.mock.calls.length, 0)
  assert.equal(calls.length, 1)

  await assert.rejects(searchService.searchLocalHybrid('radar AND', 'all', 10, 0), LocalSearchQueryError)
  assert.equal(calls.length, 1)
  assert.equal(vector.mock.calls.length, 0)
})
