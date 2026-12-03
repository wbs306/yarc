import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseCitations } from './scripts/citations.mjs'

const A = 'paper://local/b042c37c-33f0-4dcc-b8bf-b6b7a6c66a01'
const B = 'paper://arxiv/1706.03762'
const C = 'paper://doi/10.1000%2Fexample'

test('the list follows the visible answer order, not search results, and clears for uncited answers', () => {
  const answer = `Cites [C](${C}), [A](${A}), [again](paper://doi/10.1000/EXAMPLE).`
  assert.deepEqual(parseCitations(answer), [{ title: 'C', reference: C }, { title: 'A', reference: A }])
  assert.deepEqual(parseCitations('No references.'), [])
})

test('supports escaped link labels and excludes code, images, non-paper and invalid links', () => {
  const answer = [
    `\`[code](${B})\``, '~~~md', `[fenced](${B})`, '~~~', `[invalid](paper://local/not-a-uuid)`,
    `![image](${B})`, `> [quotation](${B})`, '[website](https://example.org)', `[with \\[escaped brackets\\]](${A})`,
    '[no ID](paper://search?title=Beyond%20the%20Library&year=2024)',
  ].join('\n')
  assert.deepEqual(parseCitations(answer), [
    { title: 'with [escaped brackets]', reference: A },
    { title: 'no ID', reference: 'paper://search?title=Beyond%20the%20Library&year=2024' },
  ])
})

test('the plugin keeps its citation hook without declaring automatic rule injection', async () => {
  const hooks = JSON.parse(await readFile(new URL('./hooks.json', import.meta.url), 'utf8'))
  const config = JSON.parse(await readFile(new URL('./mcp_config.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(hooks), ['yarc-citations'])
  assert.deepEqual(Object.keys(hooks['yarc-citations']), ['enabled', 'Stop'])
  const { env, variables } = config.mcpServers.library
  assert.equal(Object.hasOwn(env, 'YARC_RULES_SOURCE'), false)
  assert.equal(variables.some(variable => variable.name === 'YARC_RULES_SOURCE'), false)
})

test('stdio advertises the 4 shared library schemas without MCP App resources and relays reads, writes and errors', { timeout: 8000 }, async t => {
  const requests = []
  const token = 'synthetic-test-value-not-a-valid-app-token'
  const fixture = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const parsed = JSON.parse(body)
    requests.push({ route: req.url, usesFixtureToken: req.headers.authorization === `Bearer ${token}`, body: parsed })
    res.setHeader('Content-Type', 'application/json')
    const lookup = { action: 'abstract', source: 'semantic_scholar', paperId: 'c'.repeat(40) }
    if (parsed.name === 'yarc_notes') {
      res.end(JSON.stringify({ count: 1, notes: [{ id: 'note-fixture' }], content: [{ type: 'text', text: 'Note created' }] }))
    } else if (parsed.name === 'yarc_categories') {
      res.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'id or ids required for update' }] }))
    } else if (parsed.args.source === 'ieee') {
      res.statusCode = 403
      res.end(JSON.stringify({ error: { code: 'EXTERNAL_SEARCH_DISABLED', message: 'Enable external search first' } }))
    } else if (parsed.args.action === 'abstract') {
      res.end(JSON.stringify({ paper: { id: lookup.paperId, abstract: 'Sample external abstract' } }))
    } else {
      const paper = parsed.args.source === 'semantic_scholar' ? { id: lookup.paperId, title: 'External paper', abstractLookup: lookup } : { id: 'fixture', title: 'Example paper' }
      res.end(JSON.stringify({ papers: [paper], total: 1 }))
    }
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => { fixture.close(); fixture.closeAllConnections() })

  const cacheDir = await mkdtemp(join(tmpdir(), 'yarc-mcp-sync-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const origin = `http://127.0.0.1:${fixture.address().port}`
  const script = fileURLToPath(new URL('./scripts/mcp-server.mjs', import.meta.url))
  const child = spawn(process.execPath, [script], {
    env: { YARC_ORIGIN: origin, ANTIGRAVITY_YARC_TOKEN: token, YARC_SIDECAR_CACHE_DIR: cacheDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  t.after(async () => { child.stdin.end(); await exited })
  const output = createInterface({ input: child.stdout })
  let id = 0
  async function rawCall(method, params) {
    const received = once(output, 'line')
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })}\n`)
    const [line] = await received
    const message = JSON.parse(line)
    assert.equal(message.id, id)
    return message
  }
  async function call(method, params) {
    const message = await rawCall(method, params)
    assert.equal(message.error, undefined)
    return message.result
  }

  const init = await call('initialize', { protocolVersion: '2025-11-25' })
  assert.equal(init.protocolVersion, '2025-11-25')
  assert.deepEqual(init.capabilities, { tools: {} })
  const syncedPath = join(cacheDir, 'mcp-connection', 'global.json')
  assert.deepEqual(JSON.parse(await readFile(syncedPath, 'utf8')), { origin, token })
  if (process.platform !== 'win32') {
    assert.equal((await stat(syncedPath)).mode & 0o777, 0o600)
  }
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')

  const { tools } = await call('tools/list')
  const definitions = JSON.parse(await readFile(new URL('./library-tools.json', import.meta.url), 'utf8'))
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['yarc_categories', 'yarc_notes', 'yarc_papers', 'yarc_search_papers'])
  assert.deepEqual(tools, definitions.map(({ label, ...tool }) => tool))
  assert.equal(tools.some(tool => tool.annotations?.readOnlyHint), false)
  for (const legacy of ['yarc_library_panel', 'yarc_citation_sync', 'yarc_resolve_reference', 'yarc_open_pdf', 'yarc_rules_preferences']) {
    assert.equal(tools.some(tool => tool.name === legacy), false)
  }

  const removedTool = await call('tools/call', { name: 'yarc_library_panel', arguments: {} })
  assert.equal(removedTool.isError, true)
  const resourcesList = await rawCall('resources/list', {})
  assert.equal(resourcesList.error?.code, -32601)
  const resourcesRead = await rawCall('resources/read', { uri: 'ui://yarc/library.html' })
  assert.equal(resourcesRead.error?.code, -32601)

  const args = { query: 'example', source: 'local' }
  const result = await call('tools/call', { name: 'yarc_search_papers', arguments: args })
  assert.equal(result.structuredContent.papers[0].title, 'Example paper')
  const external = { action: 'search', source: 'semantic_scholar', query: 'external fixture', page: 2 }
  const found = await call('tools/call', { name: 'yarc_search_papers', arguments: external })
  assert.equal(found.structuredContent.papers[0].title, 'External paper')
  const lookup = found.structuredContent.papers[0].abstractLookup
  const abstract = await call('tools/call', { name: 'yarc_search_papers', arguments: lookup })
  assert.equal(abstract.structuredContent.paper.abstract, 'Sample external abstract')
  const ieee = { source: 'ieee', query: 'external fixture' }
  const blocked = await call('tools/call', { name: 'yarc_search_papers', arguments: ieee })
  assert.equal(blocked.isError, true)
  assert.equal(blocked.structuredContent.error.code, 'EXTERNAL_SEARCH_DISABLED')
  const note = { action: 'create', notes: [{ paperId: A.split('/').at(-1), title: 'Fixture note' }] }
  const created = await call('tools/call', { name: 'yarc_notes', arguments: note })
  assert.equal(created.content[0].text, 'Note created')
  assert.deepEqual(created.structuredContent, { count: 1, notes: [{ id: 'note-fixture' }] })
  const update = { action: 'update', name: 'Fixture' }
  const rejected = await call('tools/call', { name: 'yarc_categories', arguments: update })
  assert.equal(rejected.isError, true)
  assert.match(rejected.content[0].text, /id or ids/)
  assert.deepEqual(requests, [
    ...[args, external, lookup, ieee].map(args => ({ name: 'yarc_search_papers', args })),
    { name: 'yarc_notes', args: note }, { name: 'yarc_categories', args: update },
  ].map(body => ({ route: '/api/integrations/antigravity', usesFixtureToken: true, body })))
})
