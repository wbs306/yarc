import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import type { LibraryToolDatabase } from './yarc-library-tools.service.js'
import { isPublicPdfAddress, publicPdfUrl } from '../lib/antigravity-pdf-download.js'
import type { AntigravityPaperReferenceEvent, PaperReferenceInput, PaperReferenceResolution, SearchPaper } from '@yarc/shared'
import { createAntigravityPdfTickets } from '../lib/antigravity-reference.js'
import { cache } from '../lib/cache.js'
import { SSEHub } from '../lib/sse.js'
import { antigravityPath, createAntigravityRoutes } from '../routes/antigravity.js'
import { createAntigravityLibraryExecutor } from './antigravity-papers.service.js'
import { temporaryPdfService, TemporaryPdfService } from './temporary-pdf.service.js'
import { importJobService } from './import-job.service.js'
import { noteService } from './note.service.js'
import { paperService } from './paper.service.js'
import { searchCategoryService } from './search-category.service.js'
import { categoryService } from './category.service.js'
import { ieeeXploreService } from './ieee-xplore.service.js'
import { searchService } from './search.service.js'

const token = 'fixture-only-not-a-real-credential'.repeat(2)
const paperId = 'b042c37c-33f0-4dcc-b8bf-b6b7a6c66a01'
after(() => cache.destroy())

function fixture(overrides: {
  enabled?: boolean; allowExternal?: boolean; execute?: ReturnType<typeof createAntigravityLibraryExecutor>
  resolveReference?: (reference: PaperReferenceInput, localOnly: boolean) => Promise<PaperReferenceResolution>
  openPdf?: (event: AntigravityPaperReferenceEvent) => boolean
} = {}) {
  const calls: unknown[] = []
  const app = new Hono()
  app.route(antigravityPath, createAntigravityRoutes({
    token: overrides.enabled === false ? '' : token,
    allowExternal: overrides.allowExternal ?? true,
    resolveReference: overrides.resolveReference,
    openPdf: overrides.openPdf,
    execute: overrides.execute ?? (async (name, args) => { calls.push({ name, args }); return { content: [], details: {} } }),
  }))
  const post = (name: string, args: object, auth = `Bearer ${token}`) => app.request(antigravityPath, {
    method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, args }),
  })
  return { app, post, calls }
}

test('Antigravity bridge requires an integration token and exposes only POST', async () => {
  assert.equal((await fixture({ enabled: false }).post('yarc_papers', { action: 'list' })).status, 404)
  const { app, post, calls } = fixture()
  const unauthenticated = await post('yarc_papers', { action: 'list' }, 'Bearer wrong')
  assert.equal(unauthenticated.status, 401)
  assert.equal((await post('yarc_notes', { action: 'delete', noteId: 'fixture-note' }, '')).status, 401)
  assert.equal(unauthenticated.headers.get('Cache-Control'), 'no-store')
  assert.equal((await app.request(antigravityPath)).status, 404)
  assert.deepEqual(calls, [])
})

test('the existing integration token enables all 19 actions without a second token', async () => {
  const { post, calls } = fixture()
  const groups = {
    yarc_search_papers: ['search', 'abstract', 'preview', 'import'],
    yarc_papers: ['list', 'read', 'save', 'classify', 'update', 'delete'],
    yarc_categories: ['list', 'create', 'update', 'delete'],
    yarc_notes: ['list', 'create', 'update', 'delete', 'sync'],
  }
  for (const [name, actions] of Object.entries(groups)) for (const action of actions) {
    const args = { action }
    assert.equal((await post(name, args)).status, 200, name + ':' + action)
    assert.deepEqual(calls.at(-1), { name, args })
  }
  assert.equal((await post('yarc_papers', { action: 'list', type: 'search' })).status, 200)
  assert.equal((await post('yarc_system', { action: 'status' })).status, 400)
})

test('disabling external access blocks default IEEE, abstract, preview and remote imports before execution', async () => {
  const { post, calls } = fixture({ allowExternal: false })
  const blocked = [
    ['yarc_search_papers', { query: 'fixture' }],
    ['yarc_search_papers', { action: 'abstract', paperId: 'a'.repeat(40) }],
    ['yarc_search_papers', { action: 'preview', paper: { source: 'local', pdfUrl: 'https://example.test/paper.pdf' } }],
    ['yarc_search_papers', { action: 'import', papers: [{ pdfUrl: 'https://example.test/paper.pdf' }] }],
    ['yarc_papers', { action: 'save', importPdf: true, papers: [{ title: 'Fixture', url: 'https://example.test/paper.pdf' }] }],
    ['yarc_papers', { action: 'save', importPdf: true, extractMetadata: true, papers: [{ title: 'Fixture' }] }],
  ] as const
  for (const [name, args] of blocked) {
    const response = await post(name, args)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'EXTERNAL_SEARCH_DISABLED')
  }
  assert.deepEqual(calls, [])
  assert.equal((await post('yarc_search_papers', { source: 'local', query: 'fixture' })).status, 200)
  assert.equal((await post('yarc_search_papers', { action: 'import', paper: { title: 'Fixture', pdfBase64: 'JVBERi0=' } })).status, 200)
})

test('schema and transport reject invalid actions, excessive input and unsafe PDF sources', async () => {
  const { app, post, calls } = fixture()
  for (const args of [{ action: 'other' }, { action: 'read', paperId, path: '/fixture/no' }, { action: 'list', limit: -1 }]) {
    assert.equal((await post('yarc_papers', args)).status, 400)
  }
  const oversized = await app.request(antigravityPath, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Length': String(70 * 1024 * 1024 + 1) }, body: '{}',
  })
  assert.equal(oversized.status, 413)
  assert.equal((await oversized.json()).error.code, 'BODY_TOO_LARGE')
  assert.equal((await post('yarc_notes', { action: 'create', notes: [{ title: 'Missing paper ID' }] })).status, 400)
  for (const paper of [{ pdfPath: '/fixture/no.pdf' }, { pdfUrl: 'file:///fixture/no.pdf' }, { openAccessPdf: { url: 'https://127.0.0.1/no.pdf' } }, { pdfUrl: 'https://user:pass@example.test/no.pdf' }]) {
    const response = await post('yarc_search_papers', { action: 'import', paper: { title: 'Fixture', ...paper } })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'PDF_SOURCE_NOT_ALLOWED')
  }
  assert.deepEqual(calls, [])
})

test('PDF URL validation accepts public HTTPS and forbids local and reserved addresses without networking', () => {
  for (const ip of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '192.168.0.1', '169.254.169.254', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isPublicPdfAddress(ip), false, ip)
  }
  assert.equal(isPublicPdfAddress('8.8.8.8'), true)
  assert.equal(isPublicPdfAddress('2606:4700::1111'), true)
  for (const url of ['https://localhost./paper.pdf', 'https://[::1]/paper.pdf', 'https://127.1/paper.pdf', 'http://example.test/paper.pdf', 'https://example.test:3000/paper.pdf']) {
    assert.throws(() => publicPdfUrl(url))
  }
  assert.equal(publicPdfUrl('https://example.test/paper.pdf').hostname, 'example.test')
})

test('external searches delegate to the selected provider and return usable abstract calls and citations', async t => {
  const query = 'fixture-only query'
  const ieee = { id: '123456', articleNumber: '123456', title: 'IEEE result', source: 'ieee' as const, authors: [] }
  const s2 = { id: 'b'.repeat(40), doi: '10.1234/fixture', title: 'S2 result', source: 'semantic_scholar' as const, authors: [] }
  const abstract = 'A specimen abstract.'
  const ieeeSearch = t.mock.method(searchService, 'searchIEEE', async () => ({ papers: [ieee, { ...ieee, articleNumber: null, id: 'title only', title: 'Only a title' }], total: 31, page: 2, limit: 5 }))
  const s2Search = t.mock.method(searchService, 'searchSemanticScholar', async () => ({ papers: [{ ...s2, pdfUrl: 'https://example.test/fixture.pdf', metadata: 'omit me' }], total: 1, page: 1, limit: 10 }))
  const ieeeAbstract = t.mock.method(ieeeXploreService, 'fetchArticleAbstract', async () => ({ papers: [{ ...ieee, abstract }], total: 1, page: 1, limit: 1 }))
  const s2Abstract = t.mock.method(searchService, 'fetchSemanticScholarPaper', async () => ({ ...s2, abstract }))
  const { post } = fixture({ allowExternal: true, execute: createAntigravityLibraryExecutor(true) })

  const ieeeResult = await post('yarc_search_papers', { query, page: 2, limit: 5, earlyAccess: true, publication: 'Fixture', yearFrom: 2024 })
  assert.equal(ieeeResult.status, 200)
  const ieeeBody = await ieeeResult.json()
  assert.equal(ieeeBody.page, 2)
  assert.equal(ieeeBody.papers[0].reference, 'paper://ieee/123456')
  assert.equal(ieeeBody.papers[1].reference, 'paper://search?title=Only%20a%20title')
  assert.equal(ieeeBody.papers[1].abstractLookup, undefined)
  assert.deepEqual(ieeeSearch.mock.calls[0]?.arguments, [query, 'all', 2, 5, 2024, undefined, { earlyAccess: true, publication: 'Fixture' }])

  const s2Result = await post('yarc_search_papers', { source: 'semantic_scholar', query })
  assert.equal(s2Result.status, 200)
  const s2Body = await s2Result.json()
  assert.equal(s2Body.papers[0].citationMarkdown, '[S2 result](paper://doi/10.1234%2Ffixture)')
  assert.equal(s2Body.papers[0].metadata, undefined)
  assert.equal(s2Body.papers[0].pdfUrl, 'https://example.test/fixture.pdf')
  assert.deepEqual(s2Search.mock.calls[0]?.arguments, [query, 'all', 1, 20, undefined, undefined])

  for (const paper of [ieeeBody.papers[0], s2Body.papers[0]]) {
    assert.deepEqual(paper.abstractLookup, { action: 'abstract', source: paper.source, [paper.source === 'ieee' ? 'articleNumber' : 'paperId']: paper.id })
    const response = await post('yarc_search_papers', paper.abstractLookup)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).paper.abstract, abstract)
  }
  assert.deepEqual(ieeeAbstract.mock.calls[0]?.arguments, [ieee.id])
  assert.deepEqual(s2Abstract.mock.calls[0]?.arguments, [s2.id])
})

test('local search keeps the shared match count for later pages and does not invoke external providers', async t => {
  const keyword = t.mock.method(searchService, 'searchLocalKeyword', async () => ({
    papers: [{ id: paperId, title: 'Local result', source: 'local' as const, authors: [] }], total: 51, page: 1, limit: 10,
  }))
  const ieee = t.mock.method(searchService, 'searchIEEE', async () => { throw new Error('Local search must not call IEEE') })
  const { post } = fixture({ execute: createAntigravityLibraryExecutor(false) })
  const response = await post('yarc_search_papers', { source: 'local', field: 'title', query: 'Fixture', limit: 10 })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.total, 51)
  assert.equal(body.nextPage, 2)
  assert.equal(body.papers[0].reference, `paper://local/${paperId}`)
  assert.deepEqual(keyword.mock.calls[0]?.arguments, ['Fixture', 'title', 10, 0, undefined])
  assert.equal(ieee.mock.calls.length, 0)
})

test('provider failures are not reported as empty results and do not expose upstream error bodies', async t => {
  t.mock.method(searchService, 'searchSemanticScholar', async () => ({ papers: [], total: 0, page: 1, limit: 10, error: 'internal fixture detail' }))
  const { post } = fixture({ allowExternal: true, execute: createAntigravityLibraryExecutor(true) })
  const response = await post('yarc_search_papers', { source: 'semantic_scholar', query: 'fixture' })
  assert.equal(response.status, 502)
  const { error } = await response.json()
  assert.equal(error.code, 'EXTERNAL_LOOKUP_FAILED')
  assert.match(error.message, /Semantic Scholar/)
  assert.doesNotMatch(error.message, /internal fixture detail/)
})

test('loading details does not open the reader; a PDF ticket sends only to one authenticated reader', { timeout: 5000 }, async () => {
  const hub = new SSEHub()
  const events: AntigravityPaperReferenceEvent[] = []
  const paper = { id: paperId, title: 'Test paper', authors: ['A. Author'], abstract: 'Abstract', source: 'local' as const, filePath: '/fixture/private/test.pdf' }
  const { post } = fixture({
    allowExternal: false,
    resolveReference: async (original, localOnly) => {
      assert.equal(localOnly, true)
      assert.equal(original.doi, '10.1234/fixture')
      return { status: 'resolved', localPaper: paper, original }
    },
    openPdf: event => { events.push(event); return hub.sendToLatestPaperReader(event) },
  })
  const connect = (id: string, eligible: boolean) => {
    const events: unknown[] = []
    const stream = new ReadableStream<string>({ start(controller) {
      hub.add(id, controller, eligible)
    } })
    const reader = stream.getReader()
    const read = async () => {
      const { value } = await reader.read()
      if (value) events.push(JSON.parse(value.trim().slice('data: '.length)))
    }
    return { read, reader, events }
  }
  const doi = { reference: 'paper://doi/10.1234%2Ffixture', title: 'Test paper' }
  const older = connect('older', true)
  const newest = connect('newest', true)
  const ineligible = connect('non-reader', false)
  await Promise.all([older.read(), newest.read(), ineligible.read()])
  assert.equal((await post('yarc_resolve_reference', doi, 'Bearer wrong')).status, 401)
  for (const reference of ['https://example.test/', 'paper://local/../settings', 'paper://s2/xyz', 'paper://bogus/a']) {
    assert.equal((await post('yarc_resolve_reference', { reference })).status, 400)
  }
  const details = await (await post('yarc_resolve_reference', doi)).json()
  assert.equal(details.paper.abstract, 'Abstract')
  assert.equal(details.paper.filePath, undefined)
  assert.ok(details.paper.pdfTicket)
  assert.deepEqual(events, [])
  assert.equal((await post('yarc_open_pdf', { ticket: paperId })).status, 410)
  assert.equal((await post('yarc_open_pdf', { ticket: details.paper.pdfTicket, url: 'https://example.test/' })).status, 400)
  assert.deepEqual(await (await post('yarc_open_pdf', { ticket: details.paper.pdfTicket })).json(), { delivered: true })
  await newest.read()
  const expected = { type: 'antigravity-paper-reference', kind: 'local', paperId }
  assert.deepEqual(newest.events[1], expected)
  await newest.reader.cancel()
  assert.equal((await post('yarc_open_pdf', { ticket: details.paper.pdfTicket })).status, 200)
  await older.read()
  assert.deepEqual(older.events[1], expected)
  await Promise.all([older.reader.cancel(), ineligible.reader.cancel()])
  assert.equal((await post('yarc_open_pdf', { ticket: details.paper.pdfTicket })).status, 409)
})

test('only papers with PDF sources get tickets; external PDF targets are server-selected', async () => {
  const external = { id: 'external', title: 'External paper', authors: [], source: 'semantic_scholar' as const, pdfUrl: 'https://example.test/paper.pdf' }
  const citation = { reference: 'paper://arxiv/1801.00001' }
  const seen: AntigravityPaperReferenceEvent[] = []
  const { post } = fixture({
    allowExternal: true,
    resolveReference: async original => ({ status: 'ambiguous', original, candidates: [external, { ...external, title: 'Without PDF', pdfUrl: null }, { ...external, title: 'Invalid PDF', pdfUrl: 'file:///test.pdf' }] }),
    openPdf: event => { seen.push(event); return true },
  })
  const data = await (await post('yarc_resolve_reference', citation)).json()
  assert.equal(data.status, 'ambiguous')
  assert.equal(data.candidates[0].pdfUrl, undefined)
  assert.equal(data.candidates[1].pdfTicket, null)
  assert.equal(data.candidates[2].pdfTicket, null)
  assert.equal(seen.length, 0)
  assert.equal((await post('yarc_open_pdf', { ticket: data.candidates[0].pdfTicket })).status, 200)
  assert.equal(seen[0].kind === 'external' && seen[0].paper.pdfUrl, external.pdfUrl)
})

test('reader tickets expire rather than retaining stale PDF targets', () => {
  let current = 100
  const tickets = createAntigravityPdfTickets(() => current)
  const event = { type: 'antigravity-paper-reference' as const, kind: 'local' as const, paperId }
  const ticket = tickets.issue(event)
  assert.deepEqual(tickets.get(ticket), event)
  current += 10 * 60_000
  assert.equal(tickets.get(ticket), null)
})

test('local-only resolution never reaches providers when a DOI is absent from the library', async t => {
  const search = searchService as unknown as { findLocalReferenceCandidates: (input: PaperReferenceInput) => Promise<SearchPaper[]> }
  const lookup = t.mock.method(search, 'findLocalReferenceCandidates', async () => [])
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Fixture must not contact providers') })
  const [result] = await searchService.resolvePaperReferences([{ doi: '10.1234/unknown' }], { localOnly: true })
  assert.equal(result.status, 'not_found')
  assert.equal(lookup.mock.calls.length, 1)
  assert.equal(fetch.mock.calls.length, 0)
})

test('shared paper handlers read all five modes, classify and batch-edit without leaking storage fields', async t => {
  const paper = { id: paperId, title: 'Fixture', authors: ['Author'], abstract: 'Abstract', summary: 'Saved summary',
    parseStatus: 'complete', filePath: '/fixture/private/paper.pdf', metadata: { venue: 'Fixture Venue', internal: '/fixture/private' },
    parseResult: { pages: [{ page: 3, text: 'Page body' }], markdown: 'Full text body' } }
  const findMany = t.mock.fn(async (_args: { take: number }) => [paper])
  const create = t.mock.fn(async () => paper)
  const update = t.mock.fn(async () => ({ count: 1 }))
  const db = {
    paper: { findUnique: async () => paper, findMany, count: async () => 51, create, updateMany: update },
    paperChunk: { findMany: async () => [{ content: 'Chunk body', pageNumber: 3, chunkIndex: 1 }] },
  } as unknown as LibraryToolDatabase
  const classify = t.mock.method(paperService, 'updateCategory', async () => ({ updated: 1, missing: 0 }))
  const remove = t.mock.method(paperService, 'deleteMany', async () => ({ deleted: 1, missing: 1 }))
  const { post } = fixture({ execute: createAntigravityLibraryExecutor(false, { db }) })
  const run = async (args: object) => (await post('yarc_papers', args)).json()
  const list = await run({ action: 'list', query: 'Fixture', includeAbstract: true })
  assert.equal(list.total, 51)
  assert.equal(list.limit, 50)
  assert.equal(findMany.mock.calls[0]?.arguments[0]?.take, 50)
  assert.equal(list.papers[0].citationMarkdown, `[Fixture](paper://local/${paperId})`)
  assert.equal(list.papers[0].metadata, undefined)
  for (const [mode, text] of [['metadata', 'Abstract'], ['summary', 'Saved summary'], ['pages', 'Page body'], ['chunks', 'Chunk body'], ['full_text', 'Full text body']]) {
    const body = await run({ action: 'read', paperId, mode, page: 3 })
    assert.equal(body.isError, undefined, mode)
    assert.ok(body.content[0].text.includes(text), mode)
    assert.doesNotMatch(JSON.stringify(body), /\/fixture\/private|"parseResult"/)
  }
  assert.equal((await run({ action: 'save', papers: [{ title: 'Fixture' }] })).papers[0].id, paperId)
  assert.equal(create.mock.calls.length, 1)
  const categoryId = 'category-fixture'
  assert.equal((await run({ action: 'classify', categoryId, paperIds: [paperId] })).updated, 1)
  assert.deepEqual(classify.mock.calls[0]?.arguments, [[paperId], categoryId])
  assert.equal((await run({ action: 'update', paperIds: [paperId], title: 'Edited' })).count, 1)
  assert.deepEqual(update.mock.calls[0]?.arguments, [{ where: { id: { in: [paperId] } }, data: { title: 'Edited' } }])
  assert.equal((await run({ action: 'delete', paperId })).deleted, 1)
  assert.deepEqual(remove.mock.calls[0]?.arguments, [[paperId]])
})

test('collections, categories and notes reuse the shared batch handlers and sync only linked notes', async t => {
  const category = { id: 'fixture-category', name: 'Fixture Category', parentId: null, papers: [], children: [] }
  const note = { id: 'fixture-note', paperId, title: 'Note', kind: 'summary', pageNumber: 2, content: 'Note body', filePath: '/fixture/private/note.md' }
  t.mock.method(searchCategoryService, 'getCategoryTree', () => [category])
  t.mock.method(searchCategoryService, 'createCategory', () => category)
  t.mock.method(searchCategoryService, 'updateCategory', () => category)
  t.mock.method(searchCategoryService, 'getCategory', () => category)
  t.mock.method(searchCategoryService, 'deleteCategory', () => true)
  t.mock.method(searchCategoryService, 'getPapers', () => [])
  const add = t.mock.method(searchCategoryService, 'addPapers', (_id: string, papers: SearchPaper[]) => papers)
  const remove = t.mock.method(searchCategoryService, 'removePaper', () => true)
  const db = { category: { findMany: async () => [] }, note: { delete: async () => note } } as unknown as LibraryToolDatabase
  t.mock.method(categoryService, 'create', async () => category)
  t.mock.method(categoryService, 'update', async () => category)
  t.mock.method(categoryService, 'deleteMany', async () => ({ deleted: 1, papersUncategorized: 0, missing: 0 }))
  const listNotes = t.mock.method(noteService, 'listByPaper', async () => [note])
  const createNote = t.mock.method(noteService, 'create', async () => note)
  t.mock.method(noteService, 'update', async () => note)
  const sync = t.mock.method(noteService, 'syncFromFiles', async () => ({ matched: 0, synced: 0, unchanged: 0, missing: 0, failed: 0, items: [], changedPaperIds: [] }))
  const { post } = fixture({ execute: createAntigravityLibraryExecutor(false, { db }) })
  const run = async (name: string, args: object) => {
    const response = await post(name, args)
    assert.equal(response.status, 200, JSON.stringify(args))
    const body = await response.json()
    assert.equal(body.isError, undefined, JSON.stringify(body))
    return body
  }
  for (const type of ['library', 'search']) {
    const categories = (action: string, args = {}) => run('yarc_categories', { type, action, ...args })
    await categories('list')
    assert.equal((await categories('create', { name: category.name })).category.id, category.id)
    assert.equal((await categories('update', { ids: [category.id], name: 'Renamed' })).categories[0].id, category.id)
    await categories('delete', { ids: [category.id] })
  }
  for (const [action, args] of [['list', {}], ['save', { papers: [{ title: 'Fixture', articleNumber: '123456', source: 'ieee' }] }], ['delete', { paperIds: ['123456'] }]] as const) {
    await run('yarc_papers', { type: 'search', categoryId: category.id, action, ...args })
  }
  assert.equal(add.mock.calls.length, 1)
  assert.deepEqual(remove.mock.calls[0]?.arguments, [category.id, '123456'])
  const notes = (action: string, args = {}) => run('yarc_notes', { action, ...args })
  const listed = await notes('list', { paperId, kind: 'summary' })
  assert.equal(listed.notes[0].content, 'Note body')
  assert.equal(listed.notes[0].filePath, undefined)
  assert.deepEqual(listNotes.mock.calls[0]?.arguments, [paperId, { kind: 'summary' }])
  assert.equal((await notes('create', { notes: [{ paperId, title: 'A' }, { paperId, title: 'B', kind: 'summary', pageNumber: 2 }] })).count, 2)
  assert.equal(createNote.mock.calls.length, 2)
  await notes('update', { noteIds: [note.id], title: 'New title' })
  await notes('delete', { noteIds: [note.id] })
  await notes('sync', { paperId, paperIds: [paperId] })
  assert.deepEqual(sync.mock.calls[0]?.arguments, [[paperId]])
})

test('formal import and legacy save queue the same job with the restricted remote PDF policy', async t => {
  const job = { id: 'fixture-job', status: 'queued', total: 1, results: [{ filePath: '/fixture/private' }] }
  const enqueue = t.mock.method(importJobService, 'create', () => job)
  const { post } = fixture({ allowExternal: false, execute: createAntigravityLibraryExecutor(false) })
  const papers = [{ title: 'Fixture', pdfBase64: 'JVBERi0=', source: 'local' }]
  const imported = await (await post('yarc_search_papers', { action: 'import', papers, requirePdf: false, removeFromSearchCategory: { categoryId: 'saved', paperIds: ['id'] } })).json()
  assert.equal(imported.jobId, job.id)
  assert.equal(imported.job.results, undefined)
  const legacy = await (await post('yarc_papers', { action: 'save', importPdf: true, papers })).json()
  assert.equal(legacy.job.id, job.id)
  assert.equal(enqueue.mock.calls[0]?.arguments[0]?.remote?.allowExternal, false)
  assert.deepEqual(enqueue.mock.calls[0]?.arguments[0]?.removeFromSearchCategory, { categoryId: 'saved', paperIds: ['id'] })
  assert.equal(enqueue.mock.calls[1]?.arguments[0]?.remote?.allowExternal, false)
})

test('preview batches return bounded inline Markdown, use per-item options, and isolate internal preview IDs', async t => {
  const previews = new TemporaryPdfService()
  const ready = { id: 'fixture-preview', status: 'ready' as const, title: 'Preview', sourceUrl: 'https://example.test/p.pdf', path: '/fixture/private/content.md' }
  const get = t.mock.method(previews, 'get', (id: string) => id === ready.id ? ready : null)
  const builtInGet = t.mock.method(temporaryPdfService, 'get', () => ready)
  const wait = t.mock.method(previews, 'waitForReady', async () => ready)
  t.mock.method(previews, 'readContent', async () => 'Fixture full text')
  t.mock.method(previews, 'getPages', async () => [{ page: 2, text: 'Fixture page two text' }])
  t.mock.method(previews, 'create', async () => ({ ...ready, status: 'parsing', path: undefined }))
  const { post } = fixture({ allowExternal: true, execute: createAntigravityLibraryExecutor(true, { previews }) })
  const run = async (args: object) => (await post('yarc_search_papers', { action: 'preview', ...args })).json()
  assert.equal((await run({ async: true, pdfUrl: ready.sourceUrl })).status, 'parsing')
  const batch = await run({ async: true, papers: [
    { temporaryId: ready.id, mode: 'pages', startPage: 2, maxChars: 12 },
    { temporaryId: ready.id },
    { temporaryId: 'built-in-only' },
  ] })
  assert.equal(batch.status, 'partial')
  assert.ok(batch.previews[0].markdown.startsWith('[page 2]'))
  assert.equal(batch.previews[0].truncated, true)
  assert.equal(batch.previews[1].markdown, 'Fixture full text')
  assert.equal(batch.previews[2].status, 'expired')
  assert.doesNotMatch(JSON.stringify(batch), /fixture\/private|"readPath"|"sourcePath"/)
  assert.equal(get.mock.calls.length, 3)
  assert.equal(builtInGet.mock.calls.length, 0)
  assert.equal(wait.mock.calls.length, 2)
  assert.deepEqual(wait.mock.calls[0]?.arguments, [ready.id, { timeoutMs: 180_000, retryFailed: false }])
})
