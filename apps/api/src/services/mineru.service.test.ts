import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { crc32 } from 'node:zlib'
import { loadMineruContentListV2 } from '../lib/mineru-content-v2.js'
import { MinerUService, type MinerUServiceOptions } from './mineru.service.js'

type Settings = NonNullable<MinerUServiceOptions['settings']>

const TOKEN = 'test-token-secret'
const CLOUD = 'https://cloud.test/api/v4'
const UPLOAD_URL = 'https://upload.test/paper.pdf?signature=abc'
const ZIP_URL = 'https://cdn.test/result.zip'

const settings = (overrides: Partial<Settings> = {}): Settings => ({
  papersDir: '/nonexistent-papers',
  mineruProvider: 'cloud',
  mineruApiUrl: 'http://mineru.local',
  mineruApiToken: TOKEN,
  mineruCloudApiUrl: CLOUD,
  mineruCloudModelVersion: 'vlm',
  mineruCloudTimeoutMs: 60_000,
  ...overrides,
})

/** Minimal ZIP writer (stored entries) so tests do not depend on a zip CLI. */
function createZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name)
    const data = Buffer.from(content)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(33, 12) // 1980-01-01
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(33, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralDir = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(entries).length, 8)
  end.writeUInt16LE(Object.keys(entries).length, 10)
  end.writeUInt32LE(centralDir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDir, end])
}

const contentList = JSON.stringify([
  { type: 'text', text: 'Intro paragraph.', page_idx: 0 },
  { type: 'image', img_path: 'images/fig.jpg', page_idx: 1 },
  { type: 'text', text: 'Method paragraph.', page_idx: 1 },
])
const contentListV2 = JSON.stringify([
  [{ type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Intro paragraph.' }] } }],
  [{ type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Method paragraph.' }] } }],
])
const markdown = '# Title\n\nIntro paragraph.\n\n![](images/fig.jpg)\n\nMethod paragraph.\n'

// Layout observed from the MinerU cloud API (v4, MinerU 3.4.x).
const cloudZip = () => createZip({
  'full.md': markdown,
  'abc_content_list.json': contentList,
  'abc_content_list_v2.json': contentListV2,
  'abc_model.json': '[]',
  'abc_origin.pdf': '%PDF-1.4 copy',
  'layout.json': JSON.stringify({ pdf_info: [], _backend: 'vlm' }),
  'images/fig.jpg': 'jpeg-bytes',
})

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'yarc-mineru-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pdfPath = join(root, 'input.pdf')
  await writeFile(pdfPath, '%PDF-1.4 test')
  return { root, pdfPath, outputDir: join(root, 'mineru') }
}

function createService(overrides: Partial<Settings> = {}, clock = { now: 0 }) {
  const leases = { count: 0 }
  const service = new MinerUService({
    settings: settings(overrides),
    withService: async (operation) => {
      leases.count++
      return operation()
    },
    sleep: async (ms) => {
      clock.now += ms
    },
    now: () => clock.now,
    cloudPollIntervalMs: 1_000,
    cloudMaxPollIntervalMs: 5_000,
  })
  return { service, leases, clock }
}

type FetchCall = { url: string; method: string; headers: Headers; body: unknown }
type Route = (call: FetchCall) => Response | Promise<Response>

/** Route mocked fetch calls by "METHOD url"; poll responses are consumed in order. */
function mockCloudFetch(t: TestContext, routes: { batch?: Route; upload?: Route; polls?: Array<Route>; download?: Route }) {
  const calls: FetchCall[] = []
  const polls = [...(routes.polls || [])]
  t.mock.method(globalThis, 'fetch', async (...[input, init]: Parameters<typeof fetch>) => {
    const call = { url: String(input), method: init?.method || 'GET', headers: new Headers(init?.headers), body: init?.body }
    calls.push(call)
    if (call.method === 'POST' && call.url === `${CLOUD}/file-urls/batch`) {
      return routes.batch ? routes.batch(call) : Response.json({ code: 0, msg: 'ok', data: { batch_id: 'batch-1', file_urls: [UPLOAD_URL] } })
    }
    if (call.method === 'PUT' && call.url === UPLOAD_URL) {
      return routes.upload ? routes.upload(call) : new Response(null, { status: 200 })
    }
    if (call.method === 'GET' && call.url === `${CLOUD}/extract-results/batch/batch-1`) {
      const next = polls.length > 1 ? polls.shift() : polls[0]
      if (!next) throw new Error('unexpected poll')
      return next(call)
    }
    if (call.method === 'GET' && call.url === ZIP_URL) {
      return routes.download ? routes.download(call) : new Response(new Uint8Array(cloudZip()), { headers: { 'content-type': 'application/zip' } })
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`)
  })
  return calls
}

const pollState = (item: Record<string, unknown>): Route => () => Response.json({
  code: 0,
  msg: 'ok',
  data: { batch_id: 'batch-1', extract_result: [{ file_name: 'paper.pdf', ...item }] },
})

test('cloud provider uploads, polls, downloads and canonicalizes the ZIP', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const { service, leases } = createService()
  let dataId = ''
  const calls = mockCloudFetch(t, {
    batch: (call) => {
      const body = JSON.parse(String(call.body))
      dataId = body.files[0].data_id
      assert.deepEqual(body, {
        files: [{ name: 'paper.pdf', data_id: dataId }],
        model_version: 'vlm',
        language: 'en',
        enable_formula: true,
        enable_table: true,
      })
      return Response.json({ code: 0, msg: 'ok', data: { batch_id: 'batch-1', file_urls: [UPLOAD_URL] } })
    },
    polls: [
      pollState({ state: 'waiting-file' }),
      () => new Response('gateway', { status: 503 }),
      pollState({ state: 'running', extract_progress: { extracted_pages: 1, total_pages: 2 } }),
      (call) => pollState({ data_id: dataId, state: 'done', full_zip_url: ZIP_URL })(call),
    ],
  })

  const result = await service.parsePdfToDirectory(pdfPath, outputDir)

  assert.equal(leases.count, 1)
  const [batch, upload] = calls
  assert.equal(batch.headers.get('authorization'), `Bearer ${TOKEN}`)
  assert.equal(upload.method, 'PUT')
  assert.equal(upload.headers.get('content-type'), null)
  assert.equal(Buffer.from(upload.body as Uint8Array).toString(), '%PDF-1.4 test')
  assert.equal(calls.filter((call) => call.url.includes('/extract-results/')).length, 4)

  const artifacts = (await readdir(join(outputDir, 'artifacts'))).sort()
  assert.deepEqual(artifacts, ['images', 'paper.md', 'paper_content_list.json', 'paper_content_list_v2.json', 'paper_middle.json'])
  assert.deepEqual(await readdir(join(outputDir, 'artifacts', 'images')), ['fig.jpg'])
  assert.deepEqual((await readdir(outputDir)).sort(), ['artifacts', 'result.json'])

  assert.equal(result.text, markdown)
  assert.deepEqual(result.pages.map((page) => page.text), ['Intro paragraph.', 'Method paragraph.'])
  const mineru = result.metadata?.mineru as Record<string, unknown>
  assert.equal(mineru.provider, 'cloud')
  assert.equal(mineru.backend, 'vlm')
  assert.equal(mineru.resultPath, join(outputDir, 'result.json'))

  const saved = JSON.parse(await readFile(join(outputDir, 'result.json'), 'utf-8'))
  assert.equal(saved.task_id, 'batch-1')
  assert.equal(saved.status, 'completed')
  assert.equal(saved.backend, 'vlm')
  assert.equal(saved.results.paper.middle_json._backend, 'vlm')
  assert.deepEqual(saved.results.paper.image_files, ['images/fig.jpg'])
  assert.equal((await loadMineruContentListV2(result)).length, 2)
})

test('cloud provider reports API errors without leaking the token', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const { service } = createService()
  const calls = mockCloudFetch(t, {
    batch: () => Response.json({ code: 'A0202', msg: `invalid token ${TOKEN}`, trace_id: 'trace-1' }),
  })

  await assert.rejects(service.parsePdfToDirectory(pdfPath, outputDir), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'MINERU_ERROR')
    assert.match(error.message, /A0202/)
    assert.match(error.message, /trace-1/)
    assert.doesNotMatch(error.message, new RegExp(TOKEN))
    return true
  })
  assert.equal(calls.length, 1)
})

test('cloud provider surfaces failed extraction state', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const { service } = createService()
  mockCloudFetch(t, { polls: [pollState({ state: 'failed', err_code: -60010, err_msg: 'page limit exceeded' })] })

  await assert.rejects(service.parsePdfToDirectory(pdfPath, outputDir), /MinerU cloud parsing failed \(-60010\): page limit exceeded/)
})

test('cloud provider times out when the batch never finishes', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const { service, clock } = createService({ mineruCloudTimeoutMs: 10_000 })
  const calls = mockCloudFetch(t, { polls: [pollState({ state: 'running' })] })

  await assert.rejects(service.parsePdfToDirectory(pdfPath, outputDir), (error: Error & { code?: string; status?: number }) => {
    assert.equal(error.code, 'MINERU_TIMEOUT')
    assert.equal(error.status, 504)
    assert.match(error.message, /batch batch-1, last state: running/)
    return true
  })
  assert.equal(clock.now, 10_000)
  assert.ok(calls.some((call) => call.url.includes('/extract-results/')))
  assert.ok(!calls.some((call) => call.url === ZIP_URL))
})

test('cloud provider validates configuration before calling the API', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('fetch must not be called')
  })

  const missingToken = createService({ mineruApiToken: '' })
  await assert.rejects(missingToken.service.parsePdfToDirectory(pdfPath, outputDir), /MINERU_API_TOKEN is required/)
  assert.equal(missingToken.leases.count, 0)

  const invalidProvider = createService({ mineruProvider: 'remote' })
  await assert.rejects(invalidProvider.service.parsePdfToDirectory(pdfPath, outputDir), /Unsupported MINERU_PROVIDER "remote"/)

  const noOutputDir = createService()
  await assert.rejects(noOutputDir.service.parsePdf(pdfPath), /requires an output directory/)
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('local provider keeps the self-hosted /file_parse flow', async (t) => {
  const { pdfPath, outputDir } = await setup(t)
  const { service, leases } = createService({ mineruProvider: 'local', mineruApiToken: '' })
  const localZip = createZip({
    'paper/auto/paper.md': markdown,
    'paper/auto/paper_content_list.json': contentList,
    'paper/auto/paper_content_list_v2.json': contentListV2,
    'paper/auto/paper_middle.json': JSON.stringify({ pdf_info: [], _backend: 'pipeline' }),
    'paper/auto/images/fig.jpg': 'jpeg-bytes',
  })
  t.mock.method(globalThis, 'fetch', async (...[input, init]: Parameters<typeof fetch>) => {
    assert.equal(String(input), 'http://mineru.local/file_parse')
    assert.equal(init?.method, 'POST')
    const form = init?.body as FormData
    assert.equal(form.get('backend'), 'pipeline')
    assert.equal(form.get('response_format_zip'), 'true')
    return new Response(new Uint8Array(localZip), {
      headers: { 'content-type': 'application/zip', 'x-mineru-task-id': 'local-task' },
    })
  })

  const result = await service.parsePdfToDirectory(pdfPath, outputDir)

  assert.equal(leases.count, 1)
  const artifacts = (await readdir(join(outputDir, 'artifacts'))).sort()
  assert.deepEqual(artifacts, ['images', 'paper.md', 'paper_content_list.json', 'paper_content_list_v2.json', 'paper_middle.json'])
  const saved = JSON.parse(await readFile(join(outputDir, 'result.json'), 'utf-8'))
  assert.equal(saved.task_id, 'local-task')
  assert.equal(saved.backend, 'pipeline')
  assert.equal(saved.provider, 'local')
  assert.equal((result.metadata?.mineru as Record<string, unknown>).provider, 'local')
  assert.equal((await loadMineruContentListV2(result)).length, 2)
})
