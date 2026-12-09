/**
 * One-time migration: legacy per-branch Pi session files -> one session file
 * per conversation (see services/pi-session-store.ts).
 *
 *   tsx src/maintenance/migrate-pi-sessions.ts            # dry run (read-only)
 *   tsx src/maintenance/migrate-pi-sessions.ts --apply    # migrate (API must be stopped)
 *   tsx src/maintenance/migrate-pi-sessions.ts --rollback <backup-dir>
 *
 * Apply never deletes data: merged branch files are moved into a timestamped
 * backup directory together with a JSONL report that --rollback replays.
 */

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs'
import { appendFile, mkdir, readdir, rename } from 'node:fs/promises'
import { connect } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { prisma } from '@yarc/db'
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent'
import { config } from '../lib/config.js'
import {
  loadLegacyBranch,
  mergeLegacyBranches,
  pathSignature,
  serializeSession,
  SessionMergeError,
  type LoadedLegacyBranch,
} from '../lib/pi-session-merge.js'
import { PiConversationService } from '../services/pi-conversation.service.js'
import { conversationSessionDir, piSessionsRoot } from '../services/pi-session-store.js'

interface LegacySessionInfo {
  sessionFile?: string
  leafEntryId?: string | null
  updatedAt?: string
}

type Plan =
  | { kind: 'empty'; conversationId: string; legacyPi: unknown }
  | { kind: 'move'; conversationId: string; legacyPi: unknown; from: string; to: string; selection: string | null; bytes: number }
  | {
      kind: 'merge'
      conversationId: string
      legacyPi: unknown
      to: string
      content: string
      selection: string | null
      originals: Array<{ branchId: string; path: string }>
      bytesBefore: number
      entryCount: number
      verify: (manager: SessionManager) => void
    }

interface DirectoryMove { from: string; to: string }

interface ReportLine {
  /** `adopt` only moves pi-subagents child sessions of an already migrated conversation. */
  kind: Plan['kind'] | 'adopt'
  conversationId: string
  legacyPi?: unknown
  from?: string
  to?: string
  originals?: Array<{ branchId: string; path: string; backupPath: string }>
  movedDirs?: DirectoryMove[]
  selection?: string | null
}

/** pi-subagents stores child sessions in `<session dir>/<session file name without .jsonl>/`. */
const subagentDirOf = (sessionFile: string) => join(dirname(sessionFile), basename(sessionFile, '.jsonl'))

/** Child-session directories to move into the conversation directory, so deleting it removes them too. */
const plannedDirMoves = (conversationId: string, sessionFiles: string[]): DirectoryMove[] => sessionFiles
  .map(file => ({ from: subagentDirOf(file), to: join(conversationSessionDir(conversationId), basename(file, '.jsonl')) }))
  .filter(move => move.from !== move.to && existsSync(move.from))

const moveDirectories = async (moves: DirectoryMove[] = []) => {
  for (const move of moves) if (existsSync(move.from) && !existsSync(move.to)) await rename(move.from, move.to)
}

const display = new PiConversationService()
const args = process.argv.slice(2)
const apply = args.includes('--apply')
const force = args.includes('--force')
const rollbackIndex = args.indexOf('--rollback')

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`

const serverRunning = () => new Promise<boolean>(resolveCheck => {
  const socket = connect({ port: config.port, host: '127.0.0.1' })
  socket.once('connect', () => { socket.destroy(); resolveCheck(true) })
  socket.once('error', () => resolveCheck(false))
})

const readEntries = (path: string) => parseSessionEntries(readFileSync(path, 'utf8')) as any[]

/** Display projection without fields that legitimately change (variants, re-chained parents). */
const displaySignature = (manager: SessionManager, tipId: string | null) =>
  JSON.stringify(tipId
    ? display.entriesToMessages(manager.getBranch(tipId)).map(({ parentId: _parentId, variants: _variants, ...message }) => message)
    : [])

const legacySessions = (metadata: unknown): Record<string, LegacySessionInfo> | null => {
  const sessions = (metadata as any)?.pi?.sessions
  return sessions && typeof sessions === 'object' ? sessions : null
}

/** Legacy file path, or where an interrupted earlier run already moved it. */
const locateFile = (conversationId: string, path: string) => {
  if (existsSync(path)) return path
  const moved = join(conversationSessionDir(conversationId), basename(path))
  return existsSync(moved) ? moved : null
}

const planConversation = (conversation: { id: string; metadata: unknown }): Plan => {
  const legacyPi = (conversation.metadata as any)?.pi
  const sessions = legacySessions(conversation.metadata) || {}
  const records = Object.entries(sessions)
    .filter(([, info]) => typeof info?.sessionFile === 'string' && info.sessionFile)
    .sort(([a, infoA], [b, infoB]) => {
      if (a === 'main') return -1
      if (b === 'main') return 1
      return String(infoA.updatedAt || '').localeCompare(String(infoB.updatedAt || '')) || a.localeCompare(b)
    })
  if (!records.length) return { kind: 'empty', conversationId: conversation.id, legacyPi }

  const located = records.map(([branchId, info]) => {
    const path = locateFile(conversation.id, info.sessionFile!)
    if (!path) throw new SessionMergeError(`Missing session file for branch ${branchId}: ${info.sessionFile}`)
    return { branchId, info, path: resolve(path) }
  })
  const targetDir = conversationSessionDir(conversation.id)

  if (located.length === 1) {
    const [{ info, path }] = located
    const loaded = loadLegacyBranch({ branchId: 'main', fileEntries: readEntries(path), leafEntryId: info.leafEntryId }, config.dataDir)
    return {
      kind: 'move',
      conversationId: conversation.id,
      legacyPi,
      from: path,
      to: join(targetDir, basename(path)),
      selection: loaded.tipId,
      bytes: readFileSync(path).byteLength,
    }
  }

  const branches: LoadedLegacyBranch[] = located.map(({ branchId, info, path }) => loadLegacyBranch({
    branchId,
    fileEntries: readEntries(path),
    leafEntryId: info.leafEntryId,
    updatedAt: info.updatedAt,
  }, config.dataDir))
  const merged = mergeLegacyBranches(branches)
  const content = serializeSession(merged.header, merged.entries)
  const verify = (manager: SessionManager) => {
    for (const branch of branches) {
      if (pathSignature(manager, branch.tipId).join() !== pathSignature(branch.manager, branch.tipId).join()) {
        throw new SessionMergeError(`Branch ${branch.branchId} path differs after merge`)
      }
      if (displaySignature(manager, branch.tipId) !== displaySignature(branch.manager, branch.tipId)) {
        throw new SessionMergeError(`Branch ${branch.branchId} display differs after merge`)
      }
      for (const entry of branch.manager.getEntries()) {
        if (!manager.getEntry(entry.id)) throw new SessionMergeError(`Entry ${entry.id} of ${branch.branchId} lost in merge`)
      }
    }
  }
  const header = merged.header as { cwd?: string }
  verify(SessionManager.inMemory(header.cwd || config.dataDir, undefined, readEntriesFromString(content)))
  const selectedTip = merged.selectedBranchId ? merged.branchTips[merged.selectedBranchId] : null
  return {
    kind: 'merge',
    conversationId: conversation.id,
    legacyPi,
    to: join(targetDir, basename(located[0].path)),
    content,
    selection: selectedTip,
    originals: located.map(({ branchId, path }) => ({ branchId, path })),
    bytesBefore: located.reduce((sum, { path }) => sum + readFileSync(path).byteLength, 0),
    entryCount: merged.entries.length,
    verify,
  }
}

const readEntriesFromString = (content: string) => parseSessionEntries(content) as any[]

const writeDurably = async (path: string, content: string) => {
  const temp = `${path}.migrating`
  const fd = openSync(temp, 'w')
  try {
    writeSync(fd, content)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  await rename(temp, path)
}

const withoutPi = (metadata: unknown) => {
  const { pi: _pi, ...rest } = (metadata || {}) as Record<string, unknown>
  return rest
}

const run = async () => {
  if (rollbackIndex >= 0) return rollback(args[rollbackIndex + 1])
  if (apply && !force && await serverRunning()) {
    throw new Error(`Port ${config.port} is in use: stop the YARC API before migrating (or pass --force).`)
  }

  const conversations = await prisma.conversation.findMany({
    select: { id: true, metadata: true, piSessionFile: true },
    orderBy: { createdAt: 'asc' },
  })
  const plans: Plan[] = []
  const failures: Array<{ conversationId: string; error: string }> = []
  const adoptions: Array<{ conversationId: string; movedDirs: DirectoryMove[] }> = []
  let alreadyMigrated = 0
  for (const conversation of conversations) {
    if (conversation.piSessionFile) {
      alreadyMigrated += 1
      // Child sessions left in the shared root by an earlier migration run.
      const movedDirs = plannedDirMoves(conversation.id, [join(piSessionsRoot(), basename(conversation.piSessionFile))])
      if (movedDirs.length) adoptions.push({ conversationId: conversation.id, movedDirs })
      continue
    }
    if (!legacySessions(conversation.metadata)) continue
    try {
      plans.push(planConversation(conversation))
    } catch (err) {
      failures.push({ conversationId: conversation.id, error: (err as Error).message })
    }
  }

  const moves = plans.filter((plan): plan is Extract<Plan, { kind: 'move' }> => plan.kind === 'move')
  const merges = plans.filter((plan): plan is Extract<Plan, { kind: 'merge' }> => plan.kind === 'merge')
  const empties = plans.filter(plan => plan.kind === 'empty')
  const mergedBefore = merges.reduce((sum, plan) => sum + plan.bytesBefore, 0)
  const mergedAfter = merges.reduce((sum, plan) => sum + Buffer.byteLength(plan.content), 0)
  const referenced = new Set<string>([
    ...moves.map(plan => plan.from),
    ...merges.flatMap(plan => plan.originals.map(original => original.path)),
  ])
  const rootFiles = (await readdir(piSessionsRoot()).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl'))
  const unreferenced = rootFiles.map(name => resolve(piSessionsRoot(), name)).filter(path => !referenced.has(path))

  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'dry-run',
    conversations: conversations.length,
    alreadyMigrated,
    singleFileMoves: moves.length,
    singleFileMB: mb(moves.reduce((sum, plan) => sum + plan.bytes, 0)),
    multiBranchMerges: merges.length,
    mergedBefore: mb(mergedBefore),
    mergedAfter: mb(mergedAfter),
    savedAfterBackupRemoval: mb(mergedBefore - mergedAfter),
    emptyConversations: empties.length,
    subagentDirsToMove: plans.reduce((sum, plan) => sum + plannedDirMoves(plan.conversationId, plan.kind === 'move' ? [plan.from] : plan.kind === 'merge' ? plan.originals.map(original => original.path) : []).length, 0)
      + adoptions.reduce((sum, adoption) => sum + adoption.movedDirs.length, 0),
    unreferencedRootFiles: unreferenced.length,
    failures,
  }, null, 2))

  if (failures.length) {
    console.error('Migration plan has failures; nothing was changed.')
    process.exitCode = 1
    return
  }
  if (!apply) return

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = resolve(config.dataDir, '.pi', 'agent', 'session-migration-backups', stamp)
  await mkdir(join(backupDir, 'files'), { recursive: true })
  const reportPath = join(backupDir, 'report.jsonl')
  console.log(`Backup directory: ${backupDir}`)

  for (const plan of plans) {
    const report: ReportLine = { kind: plan.kind, conversationId: plan.conversationId, legacyPi: plan.legacyPi }
    let selection: string | null = null
    if (plan.kind === 'move') {
      await mkdir(conversationSessionDir(plan.conversationId), { recursive: true })
      Object.assign(report, { from: plan.from, to: plan.to, selection: plan.selection, movedDirs: plannedDirMoves(plan.conversationId, [plan.from]) })
      selection = plan.selection
      await appendFile(reportPath, `${JSON.stringify(report)}\n`)
      if (plan.from !== plan.to) await rename(plan.from, plan.to)
    } else if (plan.kind === 'merge') {
      await mkdir(conversationSessionDir(plan.conversationId), { recursive: true })
      await writeDurably(plan.to, plan.content)
      const written = SessionManager.inMemory(config.dataDir, undefined, readEntries(plan.to))
      plan.verify(written)
      const conversationBackup = join(backupDir, 'files', plan.conversationId)
      Object.assign(report, {
        to: plan.to,
        selection: plan.selection,
        originals: plan.originals.map(original => ({ ...original, backupPath: join(conversationBackup, `${original.branchId}__${basename(original.path)}`) })),
        movedDirs: plannedDirMoves(plan.conversationId, plan.originals.map(original => original.path)),
      })
      selection = plan.selection
      await appendFile(reportPath, `${JSON.stringify(report)}\n`)
    } else {
      await appendFile(reportPath, `${JSON.stringify(report)}\n`)
    }

    const current = await prisma.conversation.findUnique({ where: { id: plan.conversationId }, select: { metadata: true } })
    await prisma.conversation.update({
      where: { id: plan.conversationId },
      data: {
        metadata: withoutPi(current?.metadata) as any,
        piSessionFile: plan.kind === 'empty' ? null : plan.to,
        piSelectedEntryId: selection,
        piSelectedAt: selection ? new Date() : null,
      },
    })

    if (plan.kind === 'merge') {
      for (const original of report.originals || []) {
        await mkdir(join(backupDir, 'files', plan.conversationId), { recursive: true })
        if (existsSync(original.path) && original.path !== plan.to) await rename(original.path, original.backupPath)
      }
    }
    await moveDirectories(report.movedDirs)
  }
  for (const adoption of adoptions) {
    await appendFile(reportPath, `${JSON.stringify({ kind: 'adopt', ...adoption } satisfies ReportLine)}\n`)
    await moveDirectories(adoption.movedDirs)
  }
  console.log(`Migrated ${plans.length} conversations.`)
  console.log(`Moved subagent session directories for ${adoptions.length} already migrated conversation(s).`)
  console.log(`Done. Rollback: tsx src/maintenance/migrate-pi-sessions.ts --rollback ${backupDir}`)
}

const rollback = async (backupDir?: string) => {
  if (!backupDir) throw new Error('--rollback needs the backup directory')
  if (!force && await serverRunning()) throw new Error(`Port ${config.port} is in use: stop the YARC API first.`)
  const lines = readFileSync(join(backupDir, 'report.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as ReportLine)
  const rolledBackDir = join(backupDir, 'rolled-back')
  await mkdir(rolledBackDir, { recursive: true })
  for (const line of lines.reverse()) {
    await moveDirectories((line.movedDirs || []).map(move => ({ from: move.to, to: move.from })))
    if (line.kind === 'adopt') continue
    if (line.kind === 'move' && line.from && line.to && existsSync(line.to) && !existsSync(line.from)) {
      await rename(line.to, line.from)
    }
    if (line.kind === 'merge') {
      for (const original of line.originals || []) {
        if (existsSync(original.backupPath) && !existsSync(original.path)) await rename(original.backupPath, original.path)
      }
      // Keep the merged file (it may contain turns written after migrating).
      if (line.to && existsSync(line.to)) await rename(line.to, join(rolledBackDir, `${line.conversationId}__${basename(line.to)}`))
    }
    const current = await prisma.conversation.findUnique({ where: { id: line.conversationId }, select: { metadata: true } })
    if (!current) continue
    await prisma.conversation.update({
      where: { id: line.conversationId },
      data: {
        metadata: { ...((current.metadata || {}) as Record<string, unknown>), pi: line.legacyPi } as any,
        piSessionFile: null,
        piSelectedEntryId: null,
        piSelectedAt: null,
      },
    })
  }
  console.log(`Rolled back ${lines.length} conversations; merged files kept in ${rolledBackDir}`)
}

run()
  .catch(err => {
    console.error((err as Error).message)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
