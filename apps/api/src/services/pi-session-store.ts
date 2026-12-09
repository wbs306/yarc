/**
 * PiSessionStore - the single owner of "which Pi session file belongs to a
 * conversation" and "which path in that file is currently selected".
 *
 * Design invariants:
 * - One conversation owns exactly one Pi session JSONL. Edits, failed-turn
 *   retries and tree navigation are sibling branches inside that file.
 * - Only the conversation's Runtime Worker appends to the file. API-process
 *   readers use parsed, in-memory copies and never open it for writing, except
 *   for failed-turn persistence when no Runtime exists (see openForWrite).
 * - The database stores the file path plus the last *explicit* selection
 *   (variant switch or tree navigation). Appends do not need a database write:
 *   the newest event wins (see resolveSessionTip).
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { prisma } from '@yarc/db'
import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent'
import { config } from '../lib/config.js'

/** Runtime key / event component kept for protocol compatibility: one session per conversation. */
export const CONVERSATION_SESSION_KEY = 'main'

export interface PiSessionRef {
  conversationId: string
  sessionFile: string | null
  selectedEntryId: string | null
  selectedAt: Date | null
}

export interface PiSessionSelection {
  entryId: string | null
  at: Date | null
}

export const piSessionsRoot = () => resolve(config.dataDir, '.pi', 'agent', 'sessions')

const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/

/** Directory holding the conversation's session file. Never shared with another conversation. */
export const conversationSessionDir = (conversationId: string) => {
  if (!SAFE_SEGMENT.test(conversationId)) throw new Error(`Invalid conversation id for session storage: ${conversationId}`)
  return join(piSessionsRoot(), conversationId)
}

const isInside = (parent: string, child: string) => {
  const normalizedParent = resolve(parent)
  const normalizedChild = resolve(child)
  return normalizedChild.startsWith(`${normalizedParent}${sep}`)
}

// ── Read-only parsed snapshots ──────────────────────────────────────────────

interface CachedSnapshot {
  mtimeMs: number
  size: number
  manager: SessionManager
}

const SNAPSHOT_CACHE_LIMIT = 16
const snapshotCache = new Map<string, CachedSnapshot>()

/**
 * Parse a session file into an in-memory SessionManager. The returned manager
 * is shared through a small (path, mtime, size) cache: callers must treat it as
 * read-only (no append/branch). Use cloneSnapshot() for a mutable copy.
 */
export const loadSessionSnapshot = (sessionFile: string): SessionManager | null => {
  const path = resolve(sessionFile)
  let info: { mtimeMs: number; size: number }
  try {
    info = statSync(path)
  } catch {
    return null
  }
  const cached = snapshotCache.get(path)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    snapshotCache.delete(path)
    snapshotCache.set(path, cached)
    return cached.manager
  }
  const entries = parseSessionEntries(readFileSync(path, 'utf8')) as any[]
  const header = entries.find(entry => entry?.type === 'session')
  if (!header) throw new Error(`Not a Pi session file: ${path}`)
  const manager = SessionManager.inMemory(header.cwd || config.dataDir, undefined, entries)
  snapshotCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, manager })
  while (snapshotCache.size > SNAPSHOT_CACHE_LIMIT) snapshotCache.delete(snapshotCache.keys().next().value!)
  return manager
}

/** Mutable in-memory copy positioned at `leafId` (or the snapshot's physical leaf). */
export const cloneSnapshot = (snapshot: SessionManager, cwd: string, leafId?: string | null): SessionManager => {
  const header = snapshot.getHeader()
  const entries = snapshot.getEntries()
  const copy = SessionManager.inMemory(cwd, undefined, header ? [header as any, ...entries] : entries)
  if (leafId && copy.getEntry(leafId)) copy.branch(leafId)
  return copy
}

// ── Path selection ──────────────────────────────────────────────────────────

const entryTime = (entry: SessionEntry | undefined) => {
  const value = entry ? Date.parse(entry.timestamp) : NaN
  return Number.isFinite(value) ? value : 0
}

const orderIndex = new WeakMap<SessionManager, Map<string, number>>()

const physicalOrder = (manager: SessionManager) => {
  let index = orderIndex.get(manager)
  if (!index) {
    index = new Map(manager.getEntries().map((entry, position) => [entry.id, position]))
    orderIndex.set(manager, index)
  }
  return index
}

const isNewer = (manager: SessionManager, candidate: SessionEntry, current: SessionEntry) => {
  const delta = entryTime(candidate) - entryTime(current)
  if (delta !== 0) return delta > 0
  const order = physicalOrder(manager)
  return (order.get(candidate.id) ?? -1) > (order.get(current.id) ?? -1)
}

/** Newest entry (by timestamp, then physical order) in the whole file. */
export const newestEntry = (manager: SessionManager): SessionEntry | null => {
  let newest: SessionEntry | null = null
  for (const entry of manager.getEntries()) if (!newest || isNewer(manager, entry, newest)) newest = entry
  return newest
}

/** Newest entry inside the subtree rooted at `rootId` (the root itself included). */
export const newestDescendant = (manager: SessionManager, rootId: string): SessionEntry | null => {
  const root = manager.getEntry(rootId)
  if (!root) return null
  const membership = new Map<string, boolean>([[rootId, true]])
  const belongs = (entry: SessionEntry): boolean => {
    const chain: string[] = []
    let current: SessionEntry | undefined = entry
    let result = false
    while (current) {
      const known = membership.get(current.id)
      if (known !== undefined) { result = known; break }
      chain.push(current.id)
      current = current.parentId ? manager.getEntry(current.parentId) : undefined
    }
    for (const id of chain) membership.set(id, result)
    return result
  }
  let newest = root
  for (const entry of manager.getEntries()) {
    if (entry.id !== rootId && belongs(entry) && isNewer(manager, entry, newest)) newest = entry
  }
  return newest
}

/**
 * The active path tip: the newest event wins. If the newest file entry was
 * written after the last explicit selection, the Runtime appended on the path
 * it was using, so that entry is the tip (this also covers a crash before any
 * metadata write). Otherwise the user explicitly selected a path afterwards:
 * continue from the newest entry below that selection.
 */
export const resolveSessionTip = (manager: SessionManager, selection?: PiSessionSelection | null): string | null => {
  const newest = newestEntry(manager)
  if (!newest) return null
  const selectedId = selection?.entryId
  if (!selectedId || !manager.getEntry(selectedId)) return newest.id
  const selectedAt = selection?.at ? selection.at.getTime() : 0
  if (entryTime(newest) > selectedAt) return newest.id
  return newestDescendant(manager, selectedId)?.id || newest.id
}

// ── Database references ─────────────────────────────────────────────────────

export class PiSessionStore {
  async getRef(conversationId: string): Promise<PiSessionRef | null> {
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, piSessionFile: true, piSelectedEntryId: true, piSelectedAt: true },
    })
    if (!conversation) return null
    return {
      conversationId: conversation.id,
      sessionFile: conversation.piSessionFile,
      selectedEntryId: conversation.piSelectedEntryId,
      selectedAt: conversation.piSelectedAt,
    }
  }

  /**
   * Conversations still described by the legacy per-branch metadata. They show
   * no history until `pnpm --filter @yarc/api migrate:pi-sessions -- --apply`.
   */
  async countUnmigratedConversations(): Promise<number> {
    const rows = await prisma.conversation.findMany({ where: { piSessionFile: null }, select: { metadata: true } })
    return rows.filter(row => !!(row.metadata as any)?.pi?.sessions).length
  }

  async findConversationIdBySessionFile(sessionFile: string | undefined | null): Promise<string | undefined> {
    if (!sessionFile) return undefined
    const conversation = await prisma.conversation.findUnique({
      where: { piSessionFile: resolve(sessionFile) },
      select: { id: true },
    })
    return conversation?.id
  }

  /**
   * Persist the conversation's session path once Pi has materialized it. Pi
   * defers file creation until the first message, so an unflushed path is not
   * recorded: a recorded path that later disappears is a real data problem.
   */
  async recordSessionFile(conversationId: string, sessionFile: string | undefined | null): Promise<void> {
    if (!sessionFile) return
    const path = resolve(sessionFile)
    if (!existsSync(path)) return
    const ref = await this.getRef(conversationId)
    if (!ref || ref.sessionFile === path) return
    if (ref.sessionFile && existsSync(ref.sessionFile)) {
      throw new Error(`Conversation ${conversationId} already owns Pi session ${ref.sessionFile}`)
    }
    await prisma.conversation.update({ where: { id: conversationId }, data: { piSessionFile: path } })
  }

  async setSelection(conversationId: string, entryId: string | null, at = new Date()): Promise<void> {
    await prisma.conversation.updateMany({
      where: { id: conversationId },
      data: { piSelectedEntryId: entryId, piSelectedAt: entryId ? at : null },
    })
  }

  /**
   * Session file for a Runtime Worker. Missing recorded files are an error, not
   * a reason to start an empty session. A file present in the conversation's
   * own directory but not yet recorded (crash between flush and the metadata
   * write) is adopted.
   */
  async resolveRuntimeSessionFile(conversationId: string): Promise<string | null> {
    const ref = await this.getRef(conversationId)
    if (!ref) throw new Error('Conversation not found')
    if (ref.sessionFile) {
      if (!existsSync(ref.sessionFile)) throw new Error(`Pi 会话文件丢失：${ref.sessionFile}`)
      return ref.sessionFile
    }
    const adopted = await this.findUnrecordedFile(conversationId)
    if (adopted) await this.recordSessionFile(conversationId, adopted)
    return adopted
  }

  private async findUnrecordedFile(conversationId: string): Promise<string | null> {
    const dir = conversationSessionDir(conversationId)
    const names = await readdir(dir).catch(() => [] as string[])
    let newest: { path: string; mtimeMs: number } | null = null
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const path = join(dir, name)
      const info = await stat(path).catch(() => null)
      if (info?.isFile() && (!newest || info.mtimeMs > newest.mtimeMs)) newest = { path, mtimeMs: info.mtimeMs }
    }
    return newest?.path || null
  }

  async ensureSessionDir(conversationId: string): Promise<string> {
    const dir = conversationSessionDir(conversationId)
    await mkdir(dir, { recursive: true })
    return dir
  }

  /** Parsed read-only view of the conversation's file and its active tip. */
  async read(conversationId: string): Promise<{ ref: PiSessionRef; sessionFile: string; manager: SessionManager; tipId: string | null } | null> {
    const ref = await this.getRef(conversationId)
    if (!ref?.sessionFile) return null
    const manager = loadSessionSnapshot(ref.sessionFile)
    if (!manager) throw new Error(`Pi 会话文件丢失：${ref.sessionFile}`)
    const tipId = resolveSessionTip(manager, { entryId: ref.selectedEntryId, at: ref.selectedAt })
    return { ref, sessionFile: ref.sessionFile, manager, tipId }
  }

  async resolveTipEntryId(conversationId: string): Promise<string | null> {
    return (await this.read(conversationId))?.tipId ?? null
  }

  /** Mutable in-memory copy of the active path; never written back to disk. */
  async openReadOnlyCopy(conversationId: string | undefined, cwd: string): Promise<SessionManager> {
    if (!conversationId) return SessionManager.inMemory(cwd)
    const view = await this.read(conversationId)
    if (!view) return SessionManager.inMemory(cwd)
    return cloneSnapshot(view.manager, cwd, view.tipId)
  }

  /**
   * Persistent SessionManager for writing outside a Runtime Worker. Only valid
   * while no Runtime Worker exists for the conversation (the caller checks).
   */
  async openForWrite(conversationId: string, cwd: string): Promise<SessionManager> {
    const sessionDir = await this.ensureSessionDir(conversationId)
    const sessionFile = await this.resolveRuntimeSessionFile(conversationId)
    if (!sessionFile) return SessionManager.create(cwd, sessionDir)
    const manager = SessionManager.open(sessionFile, dirname(sessionFile), cwd)
    const ref = await this.getRef(conversationId)
    const tipId = resolveSessionTip(manager, ref ? { entryId: ref.selectedEntryId, at: ref.selectedAt } : null)
    if (tipId) manager.branch(tipId)
    return manager
  }

  /** Remove the conversation's session storage (its directory and recorded file). */
  async deleteConversationSessions(conversationId: string, sessionFile?: string | null): Promise<void> {
    const dir = conversationSessionDir(conversationId)
    if (sessionFile && !isInside(dir, sessionFile) && isInside(piSessionsRoot(), sessionFile)) {
      await rm(sessionFile, { force: true })
    }
    await rm(dir, { recursive: true, force: true })
    for (const key of [...snapshotCache.keys()]) if (key === sessionFile || isInside(dir, key)) snapshotCache.delete(key)
  }
}

export const piSessionStore = new PiSessionStore()
