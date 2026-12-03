import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { callYarcApi, syncMcpConnection } from './yarc-client.mjs'

const pluginRoot = process.env.PLUGIN_ROOT || fileURLToPath(new URL('../', import.meta.url))
try {
  await syncMcpConnection({ origin: process.env.YARC_ORIGIN, token: process.env.ANTIGRAVITY_YARC_TOKEN, pluginRoot })
} catch { /* Best-effort sync for companion Sidecar UI; never block MCP startup. */ }

const { version } = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'))
const libraryTools = JSON.parse(await readFile(new URL('../library-tools.json', import.meta.url), 'utf8'))
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const tools = libraryTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
const instructions = 'Ask for user approval before writing or deleting library data. Preview Markdown is returned inline. For local PDF imports, supply PDF bytes as pdfBase64, not a filesystem path. For papers actually cited in the final visible answer, use the YARC citationMarkdown exactly as returned. For papers found elsewhere, use Markdown links [title](paper://doi/<percent-encoded DOI>), [title](paper://arxiv/<percent-encoded ID>) or [title](paper://search?title=<percent-encoded title>&year=<year>) when no identifier is known (omit year if unknown). Never invent identifiers. Do not add citations for tool results not used in the answer.'
const text = value => [{ type: 'text', text: value }]
const toolError = (message, code) => ({ isError: true, content: text(message), ...(code ? { structuredContent: { error: { code, message } } } : {}) })
const toolResult = body => ({ content: text(JSON.stringify(body)), structuredContent: body })

async function callTool(name, args) {
  if (!tools.some(tool => tool.name === name)) return toolError('Unknown YARC tool')
  if (!args || typeof args !== 'object' || Array.isArray(args)) return toolError('Invalid tool arguments')
  const result = await callYarcApi({
    origin: process.env.YARC_ORIGIN,
    token: process.env.ANTIGRAVITY_YARC_TOKEN,
    name,
    args,
    timeoutMs: name === 'yarc_search_papers' && args.action === 'preview' ? 205_000 : 35_000,
  })
  if (!result.ok) {
    if (result.code === 'CONFIG_REQUIRED') return toolError('Configure a YARC integration token in the plugin settings.')
    if (result.code === 'INVALID_ORIGIN' || result.code === 'YARC_UNREACHABLE' || result.code === 'INVALID_RESPONSE') {
      return toolError(result.message)
    }
    return toolError(result.message, result.code)
  }
  const body = result.body
  if (!Array.isArray(body.content)) return toolResult(body)
  const { content, isError, ...structuredContent } = body
  return { content: [...content, ...text(JSON.stringify(structuredContent))], structuredContent, ...(isError ? { isError: true } : {}) }
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

async function handle(message) {
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') return fail(null, -32600, 'Invalid request')
  const { id, method, params } = message
  if (id === undefined) return // Lifecycle and other notifications need no reply.
  if (typeof id !== 'string' && typeof id !== 'number') return fail(null, -32600, 'Invalid request ID')
  switch (method) {
    case 'initialize':
      if (typeof params?.protocolVersion !== 'string') return fail(id, -32602, 'Missing protocolVersion')
      return ok(id, {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        serverInfo: { name: 'yarc-antigravity', version },
        capabilities: { tools: {} },
        instructions,
      })
    case 'ping': return ok(id, {})
    case 'tools/list': return ok(id, { tools })
    case 'tools/call': return ok(id, await callTool(params?.name, params?.arguments ?? {}))
    default: return fail(id, -32601, 'Method not found')
  }
}

const send = response => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`) }
const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity })
stdin.on('line', line => {
  if (!line.trim()) return
  if (Buffer.byteLength(line) > 71 * 1024 * 1024) { send(fail(null, -32600, 'Request too large')); return }
  let request
  try { request = JSON.parse(line) } catch { send(fail(null, -32700, 'Parse error')); return }
  handle(request).then(send, () => send(fail(request?.id ?? null, -32603, 'Internal error')))
})
