/**
 * Merge legacy "one file per YARC branch" Pi sessions into one session tree.
 *
 * Legacy edit branches were created with SessionManager.createBranchedSession,
 * which copies the shared prefix with the original entry IDs. The union of all
 * branch files, keyed by entry ID, therefore forms one tree whose paths are
 * exactly the old branches. Pure functions only: callers own all file IO.
 */

import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'

export interface LegacyBranchInput {
  branchId: string
  /** Parsed lines of the branch's JSONL (header included). */
  fileEntries: any[]
  /** Leaf persisted in conversation metadata, if any. */
  leafEntryId?: string | null
  updatedAt?: string | null
}

export interface LoadedLegacyBranch {
  branchId: string
  manager: SessionManager
  tipId: string | null
  updatedAt: number
}

export interface MergeResult {
  header: Record<string, unknown>
  entries: SessionEntry[]
  /** Displayed tip of every legacy branch inside the merged tree. */
  branchTips: Record<string, string | null>
  /** Branch the user most recently worked on; becomes the initial selection. */
  selectedBranchId: string | null
  duplicateEntries: number
}

export class SessionMergeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionMergeError'
  }
}

/** Fields createBranchedSession may rewrite when it drops label entries from a copied path. */
const comparable = (entry: any) => {
  const { parentId: _parentId, firstKeptEntryId: _firstKept, ...rest } = entry
  return JSON.stringify(rest)
}

export const loadLegacyBranch = (input: LegacyBranchInput, cwd: string): LoadedLegacyBranch => {
  const header = input.fileEntries.find(entry => entry?.type === 'session')
  if (!header) throw new SessionMergeError(`Branch ${input.branchId} has no session header`)
  // inMemory() migrates old entry versions without touching the file.
  const manager = SessionManager.inMemory(header.cwd || cwd, undefined, input.fileEntries.map(entry => ({ ...entry })))
  const entries = manager.getEntries()
  const leaf = input.leafEntryId && manager.getEntry(input.leafEntryId) ? input.leafEntryId : entries.at(-1)?.id || null
  const updatedAt = input.updatedAt ? Date.parse(input.updatedAt) : NaN
  return { branchId: input.branchId, manager, tipId: leaf, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 }
}

const entryTime = (entry: SessionEntry) => {
  const value = Date.parse(entry.timestamp)
  return Number.isFinite(value) ? value : 0
}

/**
 * Merge branches. `branches[0]` must be the base (legacy `main`) branch; its
 * header becomes the merged header. Throws SessionMergeError when the files do
 * not form one consistent tree.
 */
export const mergeLegacyBranches = (branches: LoadedLegacyBranch[]): MergeResult => {
  if (!branches.length) throw new SessionMergeError('No branches to merge')
  const base = branches[0]
  const baseHeader = base.manager.getHeader() as Record<string, unknown> | null
  if (!baseHeader) throw new SessionMergeError('Base branch has no header')
  const { parentSession: _parentSession, ...header } = baseHeader

  const byId = new Map<string, { entry: SessionEntry; comparable: string; order: number }>()
  let order = 0
  let duplicateEntries = 0
  for (const branch of branches) {
    for (const entry of branch.manager.getEntries()) {
      const existing = byId.get(entry.id)
      const key = comparable(entry)
      if (existing) {
        if (existing.comparable !== key) {
          throw new SessionMergeError(`Entry ${entry.id} differs between branch files (${branch.branchId})`)
        }
        duplicateEntries += 1
        continue
      }
      byId.set(entry.id, { entry, comparable: key, order: order++ })
    }
  }

  for (const { entry } of byId.values()) {
    if (entry.parentId && !byId.has(entry.parentId)) {
      throw new SessionMergeError(`Entry ${entry.id} references missing parent ${entry.parentId}`)
    }
  }

  // Chronological order, but every parent strictly before its children.
  const chronological = [...byId.values()].sort((a, b) => entryTime(a.entry) - entryTime(b.entry) || a.order - b.order)
  const emitted = new Set<string>()
  const entries: SessionEntry[] = []
  const emit = (id: string) => {
    const stack: string[] = []
    let current: string | null | undefined = id
    while (current && !emitted.has(current)) {
      stack.push(current)
      current = byId.get(current)!.entry.parentId
    }
    for (let index = stack.length - 1; index >= 0; index--) {
      emitted.add(stack[index])
      entries.push(byId.get(stack[index])!.entry)
    }
  }
  for (const { entry } of chronological) emit(entry.id)

  const branchTips: Record<string, string | null> = {}
  for (const branch of branches) branchTips[branch.branchId] = branch.tipId

  let selected: LoadedLegacyBranch | null = null
  for (const branch of branches) {
    if (!branch.tipId) continue
    if (!selected || branch.updatedAt > selected.updatedAt) selected = branch
  }

  return { header, entries, branchTips, selectedBranchId: selected?.branchId || null, duplicateEntries }
}

/** Serialize a merged session as JSONL. */
export const serializeSession = (header: Record<string, unknown>, entries: SessionEntry[]) =>
  [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n'

/** Entry IDs on a path, ignoring label entries (createBranchedSession re-creates labels with new IDs). */
export const pathSignature = (manager: SessionManager, tipId: string | null) =>
  tipId ? manager.getBranch(tipId).filter(entry => entry.type !== 'label').map(entry => entry.id) : []
