import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createCitationSync } from './scripts/citation-sync.mjs'
import { parseYarcOrigin, readMcpConnection, resolveMcpConnectionPath, syncMcpConnection } from './scripts/yarc-client.mjs'
import { createConnectionStore, createSidecarHandlers, resolveTranscriptRoot } from './sidecars/yarc_library/main.mjs'

class FakeResponse {
  constructor(body, { status = 200, contentType = 'application/json', headers } = {}) {
    this.status = status
    this.contentType = contentType
    this.body = body
    this.headers = headers
  }
}

const parseJson = response => JSON.parse(response.body)

test('sidecar manifest, package metadata, and frontend syntax are valid', async () => {
  const sidecarJson = JSON.parse(await readFile(new URL('./sidecars/yarc_library/sidecar.json', import.meta.url), 'utf8'))
  assert.equal(sidecarJson.command, 'node')
  assert.deepEqual(sidecarJson.args, ['main.mjs'])
  assert.equal(sidecarJson.restart_policy, 'always')
  assert.equal(sidecarJson.has_web_ui, true)
  assert.deepEqual(sidecarJson.ui_config.views, [{ path: '/', entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', title: 'YARC 文献' }])

  const pkg = JSON.parse(await readFile(new URL('./sidecars/yarc_library/package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, 'yarc_library')
  assert.equal(pkg.type, 'module')

  const html = await readFile(new URL('./sidecars/yarc_library/ui/index.html', import.meta.url), 'utf8')
  assert.match(html, /<script src="\/preload\.js"><\/script>/)
  assert.match(html, /<script defer src="\.\/app\.js"><\/script>/)
  assert.doesNotMatch(html, /type\s*=\s*["']?module/)
  for (const token of ['--muted:', '--primary:', '--accent:', '--background:', '--foreground:']) {
    assert.equal(html.includes(token), false, `index.html must not declare unprefixed ${token}`)
  }
  assert.match(html, /--yarc-muted:/)
  assert.match(html, /--yarc-primary:/)
  assert.match(html, /--yarc-accent:/)

  const appJs = await readFile(new URL('./sidecars/yarc_library/ui/app.js', import.meta.url), 'utf8')
  const check = spawnSync(process.execPath, ['--check'], { input: appJs, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})

test('resolveTranscriptRoot derives brain dir from ANTIGRAVITY_EXECUTABLE_DATA_DIR and falls back cleanly', () => {
  assert.equal(
    resolveTranscriptRoot({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/app-data/sidecar_data/yarc/yarc_library/data' }),
    '/tmp/app-data/brain',
  )
  assert.equal(
    resolveTranscriptRoot({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/tmp/unrelated/dir' }),
    join(homedir(), '.gemini', 'antigravity', 'brain'),
  )
  assert.equal(resolveTranscriptRoot({}), join(homedir(), '.gemini', 'antigravity', 'brain'))
})

test('connection store validates origins/tokens, writes 0600, preserves token, and never leaks secrets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-sidecar-cfg-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  assert.equal(parseYarcOrigin(undefined), 'http://127.0.0.1:3000')
  assert.equal(parseYarcOrigin('http://localhost:3000/'), 'http://localhost:3000')
  assert.equal(parseYarcOrigin('https://yarc.example.com/'), 'https://yarc.example.com')
  for (const bad of ['http://example.com', 'http://127.0.0.1:3000/api', 'http://u:p@127.0.0.1:3000', '${YARC_ORIGIN}']) {
    assert.throws(() => parseYarcOrigin(bad))
  }

  const tokenA = 'alpha-synthetic-token-with-at-least-32-chars'
  const tokenB = 'bravo-synthetic-token-with-at-least-32-chars'
  const mcpCacheDir = join(root, 'mcp-cache')
  const store = createConnectionStore({
    configDir: root,
    mcpCacheDir,
    env: { YARC_ORIGIN: 'http://localhost:4100', ANTIGRAVITY_YARC_TOKEN: tokenA },
  })

  const initial = await store.getPublic()
  assert.deepEqual(initial, { origin: 'http://localhost:4100', configured: true, source: 'env' })
  assert.equal(Object.hasOwn(initial, 'token'), false)

  await assert.rejects(() => store.save({ origin: 'http://example.com' }), { code: 'INVALID_ORIGIN' })
  await assert.rejects(() => store.save({ origin: 'http://127.0.0.1:3000', token: 'short' }), { code: 'INVALID_TOKEN' })
  await assert.rejects(() => store.save({ origin: 'http://127.0.0.1:3000', token: '${YARC_READ_TOKEN}' }), { code: 'INVALID_TOKEN' })

  const saved = await store.save({ origin: 'http://127.0.0.1:3200/', token: tokenB })
  assert.deepEqual(saved, { origin: 'http://127.0.0.1:3200', configured: true, source: 'saved' })
  assert.equal(Object.hasOwn(saved, 'token'), false)
  if (process.platform !== 'win32') {
    const info = await stat(join(root, 'connection.json'))
    assert.equal(info.mode & 0o777, 0o600)
  }

  // Updating origin without passing token keeps the saved token intact.
  const updatedOrigin = await store.save({ origin: 'http://localhost:3300' })
  assert.deepEqual(updatedOrigin, { origin: 'http://localhost:3300', configured: true, source: 'saved' })
  assert.equal((await store.getCredentials()).token, tokenB)

  // Clearing saved token falls back to env when env token exists, or 'none' without env.
  const clearedWithEnv = await store.save({ clearToken: true })
  assert.deepEqual(clearedWithEnv, { origin: 'http://localhost:3300', configured: true, source: 'env' })

  const bareStore = createConnectionStore({ configDir: join(root, 'bare'), mcpCacheDir, env: {} })
  assert.deepEqual(await bareStore.getPublic(), { origin: 'http://127.0.0.1:3000', configured: false, source: 'none' })
  await bareStore.save({ origin: 'http://127.0.0.1:3000', token: tokenB })
  assert.deepEqual(await bareStore.save({ clearToken: true }), { origin: 'http://127.0.0.1:3000', configured: false, source: 'none' })
})

test('MCP credential sync isolates scopes, writes 0600, lets Sidecar reuse and override, and clears stale files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-mcp-sidecar-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const cacheDir = join(root, 'cache')
  const globalRoot = join(root, '.gemini', 'config', 'plugins', 'yarc')
  const workspacePluginRoot = join(root, 'research-ws', '.agents', 'plugins', 'yarc')
  await Promise.all([mkdir(globalRoot, { recursive: true }), mkdir(workspacePluginRoot, { recursive: true })])

  const globalPath = await resolveMcpConnectionPath({ cacheDir, pluginRoot: globalRoot })
  const wsPath = await resolveMcpConnectionPath({ cacheDir, pluginRoot: workspacePluginRoot })
  assert.notEqual(globalPath, wsPath)
  assert.match(globalPath, /global\.json$/)

  const mcpToken = 'mcp-synced-synthetic-token-32-plus-chars'
  const overrideToken = 'sidecar-override-token-32-plus-characters'

  assert.equal(await syncMcpConnection({ origin: 'http://127.0.0.1:3456/', token: mcpToken, cacheDir, pluginRoot: workspacePluginRoot }), true)
  if (process.platform !== 'win32') {
    assert.equal((await stat(wsPath)).mode & 0o777, 0o600)
  }
  assert.deepEqual(await readMcpConnection({ cacheDir, pluginRoot: workspacePluginRoot }), { origin: 'http://127.0.0.1:3456', token: mcpToken })
  assert.deepEqual(await readMcpConnection({ cacheDir, pluginRoot: globalRoot }), { origin: null, token: null })

  const store = createConnectionStore({ configDir: join(root, 'cfg'), mcpCacheDir: cacheDir, pluginRoot: workspacePluginRoot, env: {} })
  const pub = await store.getPublic()
  assert.deepEqual(pub, { origin: 'http://127.0.0.1:3456', configured: true, source: 'mcp' })
  assert.equal(Object.hasOwn(pub, 'token'), false)
  assert.equal((await store.getCredentials()).token, mcpToken)

  // Manual save overrides MCP credentials, and clearing manual token falls back to MCP.
  const overridden = await store.save({ origin: 'http://localhost:3555', token: overrideToken })
  assert.deepEqual(overridden, { origin: 'http://localhost:3555', configured: true, source: 'saved' })
  assert.equal((await store.getCredentials()).token, overrideToken)

  const reverted = await store.save({ clearToken: true })
  assert.deepEqual(reverted, { origin: 'http://localhost:3555', configured: true, source: 'mcp' })
  assert.equal((await store.getCredentials()).token, mcpToken)

  // Clearing MCP token removes stale synced file.
  assert.equal(await syncMcpConnection({ origin: 'http://127.0.0.1:3456', token: '', cacheDir, pluginRoot: workspacePluginRoot }), false)
  assert.deepEqual(await readMcpConnection({ cacheDir, pluginRoot: workspacePluginRoot }), { origin: null, token: null })
  assert.deepEqual(await store.getPublic(), { origin: 'http://localhost:3555', configured: false, source: 'none' })
})

test('sidecar handlers serve UI, read citations, relay YARC APIs, and send selected papers to conversation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-sidecar-routes-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const convId = '1c492938-8779-486f-ae1e-7a984a57c91f'
  const ticket = '2e1f886e-d72a-4ab0-bec9-b62aafe13cf6'
  const expiredTicket = '00000000-0000-4000-8000-000000000001'
  const token = 'sidecar-fixture-token-at-least-32-characters'
  const yarcCalls = []
  let readerConnected = true

  const fixture = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const parsed = JSON.parse(raw)
    yarcCalls.push({ auth: req.headers.authorization, body: parsed })
    res.setHeader('Content-Type', 'application/json')
    if (parsed.name === 'yarc_resolve_reference') {
      res.end(JSON.stringify({
        status: 'resolved',
        paper: {
          title: 'Attention Is All You Need',
          authors: ['A. Vaswani'],
          year: 2017,
          source: 'arxiv',
          abstract: 'Transformers.',
          pdfTicket: ticket,
        },
        candidates: [],
      }))
    } else if (parsed.name === 'yarc_open_pdf') {
      if (parsed.args.ticket === expiredTicket) {
        res.statusCode = 410
        res.end(JSON.stringify({ error: { code: 'PDF_TICKET_EXPIRED', message: 'Expired' } }))
        return
      }
      if (!readerConnected) {
        res.statusCode = 409
        res.end(JSON.stringify({ error: { code: 'READER_NOT_CONNECTED', message: 'No reader connected' } }))
        return
      }
      res.end(JSON.stringify({ delivered: true }))
    } else if (parsed.name === 'yarc_papers') {
      res.end(JSON.stringify({ papers: [{ id: 'p-1', title: 'Local Paper', source: 'local', authors: ['L. Author'], year: 2025 }], total: 1 }))
    } else if (parsed.name === 'yarc_search_papers') {
      if (parsed.args.source === 'ieee') {
        res.statusCode = 403
        res.end(JSON.stringify({ error: { code: 'EXTERNAL_SEARCH_DISABLED', message: 'Disabled' } }))
        return
      }
      res.end(JSON.stringify({
        papers: [{
          id: 's-1',
          title: 'External Paper',
          source: parsed.args.source,
          authors: ['E. Author'],
          year: 2026,
          abstractLookup: { action: 'abstract', source: 'semantic_scholar', id: 'd'.repeat(40) },
          citationMarkdown: '[External Paper](paper://arxiv/2401.00001)',
        }],
        total: 1,
      }))
    }
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => { fixture.close(); fixture.closeAllConnections() })

  const origin = `http://127.0.0.1:${fixture.address().port}`
  const transcriptRoot = join(root, 'brain')
  const transcriptPath = join(transcriptRoot, convId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(transcriptPath), { recursive: true })
  const rows = []
  for (let i = 1; i <= 10; i++) {
    rows.push(
      JSON.stringify({ type: 'USER_INPUT', content: `Prompt ${i}` }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: `See [Paper ${i}](paper://arxiv/1706.03762)` }),
    )
  }
  await writeFile(transcriptPath, `${rows.join('\n')}\n`)

  const citationSync = createCitationSync({ cacheDir: join(root, 'cache'), transcriptRoot })
  const connectionStore = createConnectionStore({ configDir: join(root, 'cfg'), mcpCacheDir: join(root, 'mcp-cache'), env: {} })
  const sentMessages = []
  const sidecarBridge = {
    getConfig: () => ({ conversationId: convId, projectId: '' }),
    getConversationMetadata: async () => ({ response: { conversationMetadata: { metadata: { projectId: 'proj-42' } } } }),
    sendMessage: async (id, message, opts) => { sentMessages.push({ id, message, opts }); return { ok: true } },
  }

  const routes = createSidecarHandlers({ citationSync, connectionStore, sidecarBridge, ResponseCtor: FakeResponse })
  const callRoute = (method, path, data = {}) => routes.get(`${method} ${path}`)(data)

  const htmlRes = await callRoute('GET', '/')
  assert.equal(htmlRes.status, 200)
  assert.match(htmlRes.contentType, /text\/html/)
  assert.match(htmlRes.body, /YARC 文献/)

  const appRes = await callRoute('GET', '/app.js')
  assert.equal(appRes.status, 200)
  assert.match(appRes.contentType, /application\/javascript/)
  assert.match(appRes.body, /function parseCitations/)
  assert.doesNotMatch(appRes.body, /^(?:import|export)\s/m)
  const bundleCheck = spawnSync(process.execPath, ['--check'], { input: appRes.body, encoding: 'utf8' })
  assert.equal(bundleCheck.status, 0, bundleCheck.stderr)

  const citRes = await callRoute('GET', '/citations.mjs')
  assert.equal(citRes.status, 200)
  assert.match(citRes.body, /export function parseCitations/)

  // Before token configuration, citations still work while YARC API calls return CONFIG_REQUIRED.
  const cfgBefore = parseJson(await callRoute('GET', '/api/config'))
  assert.deepEqual(cfgBefore, { origin: 'http://127.0.0.1:3000', configured: false, source: 'none' })

  const needToken = await callRoute('POST', '/api/resolve-reference', { reference: 'paper://arxiv/1706.03762' })
  assert.equal(needToken.status, 400)
  assert.equal(parseJson(needToken).error.code, 'CONFIG_REQUIRED')

  const sessionsRes = parseJson(await callRoute('GET', '/api/citations/sessions'))
  assert.deepEqual(sessionsRes, { sessions: [] })

  const page1 = parseJson(await callRoute('GET', '/api/citations/history', { conversationId: convId }))
  assert.equal(page1.status, 'ready')
  assert.equal(page1.total, 10)
  assert.equal(page1.nextOffset, 8)
  assert.equal(page1.groups[0].replyNumber, 10)

  const unchanged = parseJson(await callRoute('GET', '/api/citations/history', { conversationId: convId, revision: page1.revision }))
  assert.deepEqual(unchanged, { status: 'unchanged' })

  const page2 = parseJson(await callRoute('GET', '/api/citations/history', {
    conversationId: convId,
    offset: String(page1.nextOffset),
    revision: page1.revision,
  }))
  assert.equal(page2.status, 'ready')
  assert.equal(page2.groups.length, 2)
  assert.equal(page2.nextOffset, null)

  const invalidHist = parseJson(await callRoute('GET', '/api/citations/history', { conversationId: '../bad' }))
  assert.equal(invalidHist.status, 'missing')
  assert.equal((await callRoute('GET', '/api/citations/history', { conversationId: convId, offset: '-1' })).status, 400)

  // Configure YARC connection.
  assert.equal((await callRoute('POST', '/api/config', { origin: 'http://bad.example.com' })).status, 400)
  const savedCfg = parseJson(await callRoute('POST', '/api/config', { origin, token }))
  assert.deepEqual(savedCfg, { origin, configured: true, source: 'saved' })

  // Resolve reference & open PDF.
  const resolved = parseJson(await callRoute('POST', '/api/resolve-reference', { reference: 'paper://arxiv/1706.03762', title: 'Attention' }))
  assert.equal(resolved.status, 'resolved')
  assert.equal(resolved.paper.pdfTicket, ticket)
  assert.equal(yarcCalls.at(-1).auth, `Bearer ${token}`)

  const opened = parseJson(await callRoute('POST', '/api/open-pdf', { ticket }))
  assert.deepEqual(opened, { delivered: true })

  const expiredRes = await callRoute('POST', '/api/open-pdf', { ticket: expiredTicket })
  assert.equal(expiredRes.status, 410)
  assert.equal(parseJson(expiredRes).error.code, 'PDF_TICKET_EXPIRED')

  readerConnected = false
  const disconnectedRes = await callRoute('POST', '/api/open-pdf', { ticket })
  assert.equal(disconnectedRes.status, 409)
  assert.equal(parseJson(disconnectedRes).error.code, 'READER_NOT_CONNECTED')

  // Search local & external.
  const localRes = parseJson(await callRoute('POST', '/api/search', { source: 'local', query: '', page: 1, limit: 10 }))
  assert.equal(localRes.papers[0].title, 'Local Paper')
  assert.deepEqual(yarcCalls.at(-1).body, { name: 'yarc_papers', args: { action: 'list', page: 1, limit: 10, includeAbstract: true } })

  assert.equal((await callRoute('POST', '/api/search', { source: 'semantic_scholar', query: '   ' })).status, 400)
  const s2Res = parseJson(await callRoute('POST', '/api/search', { source: 'semantic_scholar', query: 'transformers', page: 2 }))
  assert.equal(s2Res.papers[0].title, 'External Paper')
  assert.deepEqual(yarcCalls.at(-1).body, { name: 'yarc_search_papers', args: { action: 'search', source: 'semantic_scholar', query: 'transformers', page: 2, limit: 10 } })

  const ieeeBlocked = await callRoute('POST', '/api/search', { source: 'ieee', query: 'transformers' })
  assert.equal(ieeeBlocked.status, 403)
  assert.equal(parseJson(ieeeBlocked).error.code, 'EXTERNAL_SEARCH_DISABLED')

  // Send selected papers directly to active conversation.
  assert.equal((await callRoute('POST', '/api/send-papers', { conversationId: 'invalid', papers: [{ source: 'local', title: 'X' }] })).status, 400)
  assert.equal((await callRoute('POST', '/api/send-papers', { conversationId: convId, papers: [] })).status, 400)

  const sendOk = parseJson(await callRoute('POST', '/api/send-papers', {
    conversationId: convId,
    prompt: '请对比这两篇论文的方法',
    papers: [
      { source: 'local', id: 'local-1', title: 'Local Paper', authors: ['L. Author'], year: 2025 },
      { source: 'semantic_scholar', title: 'External Paper', authors: ['E. Author'], year: 2026, abstractLookup: { action: 'abstract', source: 'semantic_scholar', id: 'd'.repeat(40) } },
    ],
  }))
  assert.deepEqual(sendOk, { ok: true, conversationId: convId, count: 2 })
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].id, convId)
  assert.deepEqual(sentMessages[0].opts, { title: 'YARC 文献', projectId: 'proj-42' })
  assert.match(sentMessages[0].message, /^请对比这两篇论文的方法\n\nUser-selected paper references/)
  const payloadJson = JSON.parse(sentMessages[0].message.split('\n').at(-1))
  assert.equal(payloadJson[0].paperId, 'local-1')
  assert.deepEqual(payloadJson[1].abstractLookup, { action: 'abstract', source: 'semantic_scholar', id: 'd'.repeat(40) })

  // Returns 503 when sidecarBridge.sendMessage is unavailable.
  const noBridgeRoutes = createSidecarHandlers({ citationSync, connectionStore, sidecarBridge: null, ResponseCtor: FakeResponse })
  const unavailable = await noBridgeRoutes.get('POST /api/send-papers')({
    conversationId: convId,
    papers: [{ source: 'local', id: 'local-1', title: 'Local Paper' }],
  })
  assert.equal(unavailable.status, 503)
  assert.equal(parseJson(unavailable).error.code, 'SIDECAR_UNAVAILABLE')
})

test('bundled GET /app.js runs as a classic script in Sidecar DOM, updates config badge, and loads citations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-sidecar-vm-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const convId = '1c492938-8779-486f-ae1e-7a984a57c91f'
  const mcpToken = 'vm-mcp-synced-token-at-least-32-characters'
  const mcpOrigin = 'http://127.0.0.1:3888'
  const mcpCacheDir = join(root, 'mcp-cache')
  const transcriptRoot = join(root, 'brain')
  const transcriptPath = join(transcriptRoot, convId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(transcriptPath), { recursive: true })
  await writeFile(transcriptPath, `${[
    JSON.stringify({ type: 'USER_INPUT', content: 'Find paper' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Cited [Attention](paper://arxiv/1706.03762).' }),
  ].join('\n')}\n`)

  await syncMcpConnection({ origin: mcpOrigin, token: mcpToken, cacheDir: mcpCacheDir, pluginRoot: join(root, 'plugin') })
  const citationSync = createCitationSync({ cacheDir: join(root, 'cache'), transcriptRoot })
  const connectionStore = createConnectionStore({ configDir: join(root, 'cfg'), mcpCacheDir, pluginRoot: join(root, 'plugin'), env: {} })
  const routes = createSidecarHandlers({ citationSync, connectionStore, ResponseCtor: FakeResponse })
  const bundle = (await routes.get('GET /app.js')()).body

  class Element {
    constructor(tag) {
      this.tag = tag
      this.children = []
      this.handlers = {}
      this.attributes = {}
      this.style = {}
      this.dataset = {}
      this.value = ''
      this.textContent = ''
      this.hidden = false
    }
    addEventListener(event, handler) { this.handlers[event] = handler }
    append(...children) { this.children.push(...children) }
    remove() {}
    replaceChildren() { this.children = [] }
    setAttribute(name, value) { this.attributes[name] = value }
    querySelectorAll(tag) {
      return this.children.flatMap(child => child instanceof Element ? [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)] : [])
    }
  }
  const elements = new Map()
  const el = id => {
    if (!elements.has(id)) elements.set(id, new Element(id))
    return elements.get(id)
  }
  el('config-badge').textContent = '检查中'

  const windowObj = {
    location: { search: '', pathname: '/' },
    addEventListener() {},
    sidecar: {
      conversationId: convId,
      async fetch(targetUrl, options = {}) {
        const parsed = new URL(targetUrl, 'http://127.0.0.1')
        const method = (options.method || 'GET').toUpperCase()
        const handler = routes.get(`${method} ${parsed.pathname}`)
        assert.ok(handler, `Unexpected sidecar route ${method} ${parsed.pathname}`)
        const data = method === 'GET'
          ? Object.fromEntries(parsed.searchParams.entries())
          : (options.body ? JSON.parse(options.body) : {})
        const res = await handler(data)
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          async json() { return JSON.parse(res.body) },
        }
      },
    },
  }
  const documentObj = {
    visibilityState: 'visible',
    documentElement: el('html'),
    getElementById: el,
    createElement: tag => new Element(tag),
    addEventListener() {},
  }
  class MutationObserverMock {
    observe() {}
  }

  runInNewContext(bundle, {
    window: windowObj,
    document: documentObj,
    URL,
    URLSearchParams,
    Headers,
    MutationObserver: MutationObserverMock,
    getComputedStyle: () => ({ getPropertyValue: () => '', color: '' }),
    setTimeout: (fn, delay) => setTimeout(fn, delay === 1500 ? 20 : delay).unref(),
    clearTimeout,
  })

  for (let i = 0; i < 60 && (el('config-badge').textContent === '检查中' || el('citations').querySelectorAll('h3').length === 0); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(el('config-badge').textContent, '已同步 MCP')
  assert.equal(el('config-origin').value, mcpOrigin)
  assert.equal(el('sync-badge').textContent, '历史已读取')
  assert.equal(el('citations').querySelectorAll('h3').length, 1)
  assert.match(el('citations').querySelectorAll('span')[1].textContent, /Attention/)
})
