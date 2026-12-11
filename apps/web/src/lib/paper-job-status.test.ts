import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyPaperJobEvent,
  countPaperJobs,
  lastParseError,
  processingBadgeFor,
  taskTypeLabel,
  type PaperJobEvent,
  type PaperJobMap,
} from './paper-job-status'

const apply = (events: PaperJobEvent[], initial: PaperJobMap = {}) =>
  events.reduce((jobs, event) => applyPaperJobEvent(jobs, event), initial)

test('tracks a reparse round from queued to completed with follow-up jobs', () => {
  const running = apply([
    { paperId: 'p1', jobType: 'parse_pdf', status: 'queued' },
    { paperId: 'p1', jobType: 'parse_pdf', status: 'processing' },
    // Follow-up jobs are queued before the parse job reports completion.
    { paperId: 'p1', jobType: 'generate_embedding', status: 'queued' },
    { paperId: 'p1', jobType: 'parse_pdf', status: 'completed' },
  ])
  assert.deepEqual(countPaperJobs(running), { total: 2, finished: 1, failed: 0, succeeded: 1, active: 1 })

  const done = apply([{ paperId: 'p1', jobType: 'generate_embedding', status: 'completed' }], running)
  assert.deepEqual(countPaperJobs(done), { total: 2, finished: 2, failed: 0, succeeded: 2, active: 0 })
})

test('keeps failure reasons only for failed jobs', () => {
  const jobs = apply([
    { paperId: 'p1', jobType: 'parse_pdf', status: 'processing', error: 'ignored' },
    { paperId: 'p2', jobType: 'parse_pdf', status: 'queued' },
    { paperId: 'p1', jobType: 'parse_pdf', status: 'failed', error: 'MinerU cloud API error (A0202): token error' },
    { paperId: 'p2', jobType: 'parse_pdf', status: 'completed' },
  ])
  assert.deepEqual(countPaperJobs(jobs), { total: 2, finished: 2, failed: 1, succeeded: 1, active: 0 })
  assert.equal(jobs['p1:parse_pdf'].error, 'MinerU cloud API error (A0202): token error')
  assert.equal(jobs['p2:parse_pdf'].error, undefined)
})

test('starts a new round when work begins after the previous round finished', () => {
  const finished = apply([
    { paperId: 'p1', jobType: 'parse_pdf', status: 'queued' },
    { paperId: 'p1', jobType: 'parse_pdf', status: 'failed', error: 'boom' },
  ])
  const next = applyPaperJobEvent(finished, { paperId: 'p2', jobType: 'parse_pdf', status: 'queued' })
  assert.deepEqual(Object.keys(next), ['p2:parse_pdf'])

  // A late terminal event does not reset the finished round.
  const late = applyPaperJobEvent(finished, { paperId: 'p3', jobType: 'extract_abstract', status: 'completed' })
  assert.deepEqual(Object.keys(late).sort(), ['p1:parse_pdf', 'p3:extract_abstract'])
})

test('library badges flag only unfinished or failed processing', () => {
  assert.equal(processingBadgeFor({ parseStatus: 'completed', embeddingStatus: 'completed' }), null)
  assert.equal(processingBadgeFor({ parseStatus: 'temporary', embeddingStatus: 'temporary' }), null)
  assert.deepEqual(processingBadgeFor({ parseStatus: 'processing', embeddingStatus: 'completed' })?.label, '解析中')
  assert.deepEqual(processingBadgeFor({ parseStatus: 'pending', embeddingStatus: 'pending' })?.label, '待解析')
  assert.deepEqual(processingBadgeFor({ parseStatus: 'completed', embeddingStatus: 'failed' })?.tone, 'failed')
  assert.deepEqual(processingBadgeFor({ parseStatus: 'completed', embeddingStatus: 'pending' })?.label, '待向量化')

  const failed = processingBadgeFor({
    parseStatus: 'failed',
    embeddingStatus: 'pending',
    metadata: { jobError: { type: 'parse_pdf', message: 'MinerU cloud parsing failed: page limit exceeded' } },
  })
  assert.equal(failed?.label, '解析失败')
  assert.equal(failed?.tone, 'failed')
  assert.match(failed?.title || '', /page limit exceeded/)
})

test('taskTypeLabel names backend task types for the queue panel', () => {
  assert.equal(taskTypeLabel('parse_pdf'), 'PDF 解析')
  assert.equal(taskTypeLabel('summarize'), '论文总结')
  assert.equal(taskTypeLabel('future_job'), 'future_job')
})

test('lastParseError ignores other job errors and truncates long messages', () => {
  assert.equal(lastParseError({ metadata: { jobError: { type: 'summarize', message: 'x' } } }), '')
  assert.equal(lastParseError({ metadata: null }), '')
  const long = lastParseError({ metadata: { jobError: { type: 'parse_pdf', message: 'e'.repeat(500) } } })
  assert.equal(long.length, 401)
  assert.ok(long.endsWith('…'))
})
