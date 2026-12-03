import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { indexFinalReplies, readCitationPage, visibleReplyText } from './citation-history.mjs'
import { parseCitations } from './citations.mjs'

const uuidPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const uuid = new RegExp(`^${uuidPattern}$`, 'i')
const snapshotName = new RegExp(`^(${uuidPattern})\\.json$`)
const retentionMs = 24 * 60 * 60_000
const snapshotLimit = 24
const tailLimit = 512 * 1024
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const normalizePrompt = text => {
  const wrapped = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text)
  return (wrapped?.[1] ?? text).replace(/\r\n/g, '\n').trim()
}

function extractFinalReply(transcript, lastUserInput, offset = 0) {
  if (typeof lastUserInput !== 'string' || !lastUserInput.trim()) return null
  let user = null
  let response = null
  let position = 0
  let invalid = false
  for (const line of transcript.split('\n')) {
    const lineStart = position
    position += line.length + 1
    if (!line.trim()) continue
    let entry
    try { entry = JSON.parse(line) } catch { invalid = true; continue }
    if (entry?.type === 'USER_INPUT') {
      user = typeof entry.content === 'string' ? normalizePrompt(entry.content) : null
      response = null
      invalid = false
    } else if (entry?.type === 'PLANNER_RESPONSE' && user !== null) {
      response = { entry, lineStart }
    }
  }
  if (invalid || user !== normalizePrompt(lastUserInput)) return null
  const answer = visibleReplyText(response?.entry)
  if (answer === null) return null
  const byteOffset = offset + Buffer.byteLength(transcript.slice(0, response.lineStart))
  const replyKey = `${byteOffset}:${createHash('sha256').update(answer).digest('hex')}`
  return { citations: parseCitations(answer), replyKey }
}

export function extractFinalCitations(transcript, lastUserInput) {
  return extractFinalReply(transcript, lastUserInput)?.citations ?? null
}

async function openTranscript(root, conversationId, inputPath) {
  const expected = join(await realpath(root), conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  if (await realpath(inputPath ?? expected) !== expected || !(await lstat(expected)).isFile()) return null
  return open(expected, 'r')
}

const transcriptRevision = info => createHash('sha256').update(`${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`).digest('hex')

async function readTranscript(root, inputPath, conversationId) {
  if (typeof inputPath !== 'string') return null
  const handle = await openTranscript(root, conversationId, inputPath)
  if (!handle) return null
  try {
    const info = await handle.stat()
    if (!info.isFile()) return null
    const start = Math.max(0, info.size - tailLimit)
    const buffer = Buffer.alloc(info.size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    const data = buffer.subarray(0, bytesRead)
    const newline = start ? data.indexOf(10) : -1
    if (start && newline < 0) return null
    const skip = newline + 1
    return { transcript: data.subarray(skip).toString('utf8'), offset: start + skip }
  } finally {
    await handle.close()
  }
}

function workspaceForPlugin(pluginRoot) {
  const plugins = dirname(pluginRoot)
  const agents = dirname(plugins)
  return basename(plugins) === 'plugins' && basename(agents) === '.agents' ? dirname(agents) : null
}

export function createCitationSync({
  cacheDir = join(homedir(), '.cache', 'yarc-antigravity-citations'),
  transcriptRoot = join(homedir(), '.gemini', 'antigravity', 'brain'),
  pluginRoot = process.env.PLUGIN_ROOT || fileURLToPath(new URL('../', import.meta.url)),
  now = Date.now,
} = {}) {
  const workspace = workspaceForPlugin(resolve(pluginRoot))
  let scope
  let historyIndex
  const getScope = async () => {
    if (!scope) scope = (async () => {
      const root = workspace ? await realpath(workspace).catch(() => workspace) : null
      const key = root ? createHash('sha256').update(root).digest('hex') : 'global'
      return { root, dir: join(cacheDir, 'automatic', key) }
    })()
    return scope
  }
  const file = (dir, id) => join(dir, `${id}.json`)
  const read = async path => {
    try {
      const data = JSON.parse(await readFile(path, 'utf8'))
      if (Number.isFinite(data?.updatedAt) && Array.isArray(data.citations)) return data
    } catch { /* Snapshot is absent or unreadable. */ }
    return null
  }
  const write = async (dir, id, value) => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = join(dir, `${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
      await rename(tmp, file(dir, id))
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
  const list = async dir => {
    const names = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const records = await Promise.all(names.filter(entry => entry.isFile() && snapshotName.test(entry.name)).map(async entry => {
      const id = entry.name.slice(0, -5)
      const data = await read(file(dir, id))
      return data ? { ...data, id } : null
    }))
    return records.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
  }
  const fresh = entry => entry && entry.updatedAt + retentionMs > now()
  const prune = async dir => {
    const entries = await list(dir)
    await Promise.all(entries.filter((entry, index) => index >= snapshotLimit || !fresh(entry)).map(async entry => {
      const path = file(dir, entry.id)
      if ((await read(path))?.updatedAt === entry.updatedAt) await rm(path, { force: true }).catch(() => {})
    }))
  }

  return {
    async list() {
      const { dir } = await getScope()
      const sessions = (await list(dir)).filter(fresh).slice(0, snapshotLimit).map(({ id, workspace, updatedAt }) => ({ id, workspace, updatedAt }))
      return { sessions }
    },
    async read(id) {
      if (typeof id !== 'string' || !uuid.test(id)) return { status: 'missing' }
      const { dir } = await getScope()
      const entry = await read(file(dir, id.toLowerCase()))
      return fresh(entry) ? { status: entry.status, updatedAt: entry.updatedAt, citations: entry.citations } : { status: 'missing' }
    },
    async history(conversationId, { offset = 0, revision } = {}) {
      if (typeof conversationId !== 'string' || !uuid.test(conversationId) || !Number.isSafeInteger(offset) || offset < 0) return { status: 'missing' }
      const id = conversationId.toLowerCase()
      let handle
      try {
        handle = await openTranscript(transcriptRoot, id)
        if (!handle) return { status: 'missing' }
        const info = await handle.stat()
        if (!info.isFile()) return { status: 'missing' }
        const current = transcriptRevision(info)
        if (!offset && revision === current) return { status: 'unchanged' }
        if (offset && revision !== current) return { status: 'changed' }
        const existing = historyIndex
        const replies = existing?.id === id && existing.revision === current ? existing.replies : await indexFinalReplies(handle, info.size)
        const page = await readCitationPage(handle, replies, offset)
        if (!page || transcriptRevision(await handle.stat()) !== current) return { status: 'changed' }
        historyIndex = { id, revision: current, replies }
        return { status: 'ready', revision: current, updatedAt: info.mtimeMs, ...page }
      } catch (error) {
        return { status: error?.code === 'ENOENT' ? 'missing' : 'unavailable' }
      } finally {
        await handle?.close().catch(() => {})
      }
    },
    async capture(event) {
      // Only the end of a run can produce a new snapshot. Never enumerate the host's conversations.
      if (event?.fullyIdle !== true || typeof event.conversationId !== 'string' || !uuid.test(event.conversationId)) return
      const { root, dir } = await getScope()
      const workspaces = Array.isArray(event.workspacePaths) ? event.workspacePaths.filter(path => typeof path === 'string' && isAbsolute(path)).slice(0, 16) : []
      if (root && !(await Promise.all(workspaces.map(path => realpath(path).catch(() => null)))).includes(root)) return
      const id = event.conversationId.toLowerCase()
      const startedAt = now()
      const previous = await read(file(dir, id))
      let reply = null
      if (event.terminationReason === 'model_stop') {
        for (let attempt = 0; attempt < 3; attempt++) {
          const log = await readTranscript(transcriptRoot, event.transcriptPath, id).catch(() => null)
          reply = log ? extractFinalReply(log.transcript, event.lastUserInput, log.offset) : null
          if (reply && reply.replyKey !== previous?.replyKey) break
          if (attempt < 2) await pause(125)
        }
      }
      const current = await read(file(dir, id))
      if (current?.updatedAt > startedAt || (reply && current?.replyKey === reply.replyKey && fresh(current))) return
      await write(dir, id, {
        updatedAt: startedAt,
        workspace: basename(root || workspaces[0] || '').slice(0, 120),
        status: reply ? 'ready' : 'unavailable',
        citations: reply?.citations ?? [], replyKey: reply?.replyKey ?? current?.replyKey,
      })
      await prune(dir)
    },
  }
}
