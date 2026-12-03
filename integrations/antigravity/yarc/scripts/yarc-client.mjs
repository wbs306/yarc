import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const placeholderPattern = /\$\{[^}]+\}/

export function isValidYarcToken(value) {
  return typeof value === 'string' && !placeholderPattern.test(value) && value.length >= 32
}

export function parseYarcOrigin(raw) {
  if (raw === undefined || raw === null) return 'http://127.0.0.1:3000'
  if (typeof raw !== 'string') throw new Error('Invalid YARC origin')
  const trimmed = raw.trim()
  if (!trimmed) return 'http://127.0.0.1:3000'
  if (placeholderPattern.test(trimmed)) throw new Error('Unexpanded origin placeholder')
  const address = new URL(trimmed)
  const loopback = loopbackHosts.has(address.hostname)
  if ((address.protocol !== 'https:' && !(address.protocol === 'http:' && loopback)) ||
      address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
    throw new Error('Invalid YARC origin')
  }
  return address.origin
}

export function yarcEndpoint(raw) {
  return new URL('/api/integrations/antigravity', parseYarcOrigin(raw))
}

function workspaceForPlugin(pluginRoot) {
  const resolved = resolve(pluginRoot)
  const plugins = dirname(resolved)
  const agents = dirname(plugins)
  return basename(plugins) === 'plugins' && basename(agents) === '.agents' ? dirname(agents) : null
}

export async function resolveMcpConnectionPath({
  cacheDir,
  pluginRoot,
  env = process.env,
} = {}) {
  const baseDir = cacheDir || (typeof env.YARC_SIDECAR_CACHE_DIR === 'string' && env.YARC_SIDECAR_CACHE_DIR.trim()
    ? env.YARC_SIDECAR_CACHE_DIR.trim()
    : join(homedir(), '.cache', 'yarc-antigravity-sidecar'))
  const effectiveRoot = pluginRoot || env.PLUGIN_ROOT || fileURLToPath(new URL('../', import.meta.url))
  const workspace = workspaceForPlugin(effectiveRoot)
  const root = workspace ? await realpath(workspace).catch(() => workspace) : null
  const scope = root ? createHash('sha256').update(root).digest('hex') : 'global'
  return join(baseDir, 'mcp-connection', `${scope}.json`)
}

export async function syncMcpConnection({ origin, token, cacheDir, pluginRoot, env = process.env } = {}) {
  const filePath = await resolveMcpConnectionPath({ cacheDir, pluginRoot, env })
  if (!isValidYarcToken(token)) {
    await rm(filePath, { force: true }).catch(() => {})
    return false
  }
  let normalizedOrigin
  try {
    normalizedOrigin = parseYarcOrigin(origin)
  } catch {
    return false
  }
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, JSON.stringify({ origin: normalizedOrigin, token }), { mode: 0o600, flag: 'wx' })
    await rename(tmp, filePath)
    return true
  } catch {
    await rm(tmp, { force: true }).catch(() => {})
    return false
  }
}

export async function readMcpConnection({ cacheDir, pluginRoot, env = process.env } = {}) {
  try {
    const filePath = await resolveMcpConnectionPath({ cacheDir, pluginRoot, env })
    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { origin: null, token: null }
    let origin = null
    if (typeof raw.origin === 'string' && raw.origin.trim()) {
      try { origin = parseYarcOrigin(raw.origin) } catch { origin = null }
    }
    const token = isValidYarcToken(raw.token) ? raw.token : null
    return { origin, token }
  } catch {
    return { origin: null, token: null }
  }
}

export async function callYarcApi({ origin, token, name, args, timeoutMs = 35_000 }) {
  if (!isValidYarcToken(token)) {
    return { ok: false, status: 400, code: 'CONFIG_REQUIRED', message: 'Configure a YARC integration token.' }
  }
  let url
  try {
    url = yarcEndpoint(origin)
  } catch {
    return { ok: false, status: 400, code: 'INVALID_ORIGIN', message: 'Configure a YARC HTTPS origin, or a loopback HTTP origin.' }
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, args }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await response.json().catch(() => null)
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        code: body?.error?.code,
        message: body?.error?.message ?? 'YARC request failed.',
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, status: 502, code: 'INVALID_RESPONSE', message: 'Invalid YARC response.' }
    }
    return { ok: true, body }
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      return {
        ok: false,
        status: 504,
        code: 'LOOKUP_TIMEOUT',
        message: 'Timed out waiting for YARC. Check the result in YARC before retrying a write.',
      }
    }
    return {
      ok: false,
      status: 502,
      code: 'YARC_UNREACHABLE',
      message: 'Could not reach YARC. Check the address, connection, and server status.',
    }
  }
}
