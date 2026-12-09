import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent'
import { loadLegacyBranch, mergeLegacyBranches, pathSignature, serializeSession, SessionMergeError } from '../lib/pi-session-merge.js'
import { buildVariantIndex, PiConversationService } from './pi-conversation.service.js'
import { cloneSnapshot, loadSessionSnapshot, resolveSessionTip } from './pi-session-store.js'

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }) as any
const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 1 }) as any
const tick = () => new Promise(resolveTick => setTimeout(resolveTick, 3))
const read = async (path: string) => parseSessionEntries(await readFile(path, 'utf8')) as any[]

/** Reproduce the legacy createBranchFromEdit behaviour for a non-root user turn. */
const legacyEditBranch = (sourceFile: string, directory: string, editedUserId: string, text: string) => {
  const manager = SessionManager.open(sourceFile, directory)
  const file = manager.createBranchedSession(manager.getEntry(editedUserId)!.parentId!)!
  const branch = SessionManager.open(file, directory)
  branch.appendMessage(user(text))
  branch.appendMessage(reply(`${text} reply`))
  return branch
}

describe('legacy session merge', () => {
  it('merges edit branches, a fresh-root branch and re-created labels into one verifiable tree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-merge-'))
    try {
      const main = SessionManager.create(directory, directory)
      main.appendModelChange('openai', 'model-a')
      main.appendThinkingLevelChange('medium')
      const u1 = main.appendMessage(user('u1'))
      const a1 = main.appendMessage(reply('a1'))
      main.appendLabelChange(a1, 'checkpoint')
      const u2 = main.appendMessage(user('u2'))
      main.appendMessage(reply('a2'))
      await tick()

      // Edit u2: the copied prefix drops the label and re-creates it with a new ID.
      const edit = legacyEditBranch(main.getSessionFile()!, directory, u2, 'u2 edited')
      await tick()
      // Nested edit of the edit branch's new turn.
      const nested = legacyEditBranch(edit.getSessionFile()!, directory, edit.getBranch().at(-2)!.id, 'u2 edited again')
      await tick()
      // Legacy root edit ended up as an unrelated fresh session.
      const fresh = SessionManager.create(directory, directory)
      fresh.appendModelChange('openai', 'model-a')
      fresh.appendThinkingLevelChange('medium')
      const freshUser = fresh.appendMessage(user('u1 rewritten'))
      fresh.appendMessage(reply('fresh reply'))

      const inputs = [
        { branchId: 'main', file: main.getSessionFile()!, updatedAt: '2026-01-01T00:00:00Z' },
        { branchId: 'edit-1', file: edit.getSessionFile()!, updatedAt: '2026-01-02T00:00:00Z' },
        { branchId: 'edit-2', file: nested.getSessionFile()!, updatedAt: '2026-01-04T00:00:00Z' },
        { branchId: 'edit-3', file: fresh.getSessionFile()!, updatedAt: '2026-01-03T00:00:00Z' },
      ]
      const branches = await Promise.all(inputs.map(async input => loadLegacyBranch({
        branchId: input.branchId,
        fileEntries: await read(input.file),
        updatedAt: input.updatedAt,
      }, directory)))
      const merged = mergeLegacyBranches(branches)
      assert.equal(merged.selectedBranchId, 'edit-2')
      assert.ok(merged.duplicateEntries > 0)
      assert.equal((merged.header as any).parentSession, undefined)

      const mergedFile = join(directory, 'merged.jsonl')
      await writeFile(mergedFile, serializeSession(merged.header, merged.entries))
      const tree = loadSessionSnapshot(mergedFile)!
      // Parents always precede children.
      const seen = new Set<string>()
      for (const entry of tree.getEntries()) {
        if (entry.parentId) assert.ok(seen.has(entry.parentId), `parent of ${entry.id} precedes it`)
        seen.add(entry.id)
      }

      const display = new PiConversationService()
      for (const branch of branches) {
        assert.deepEqual(pathSignature(tree, branch.tipId), pathSignature(branch.manager, branch.tipId))
        const strip = (messages: any[]) => messages.map(({ parentId: _p, variants: _v, ...message }) => message)
        assert.deepEqual(
          strip(display.entriesToMessages(tree.getBranch(branch.tipId!))),
          strip(display.entriesToMessages(branch.manager.getBranch(branch.tipId!))),
        )
      }

      // Variants: the second turn has three versions (original, edit, edit of
      // the edit); u1 and the fresh root are siblings at the root.
      const index = buildVariantIndex(tree)
      const lastUser = (tip: string) => tree.getBranch(tip).filter(entry => entry.type === 'message' && (entry as any).message.role === 'user').at(-1)!.id
      assert.deepEqual(index.groups.get(index.groupOf.get(u2)!), [u2, lastUser(merged.branchTips['edit-1']!), lastUser(merged.branchTips['edit-2']!)])
      assert.deepEqual(index.groups.get(index.groupOf.get(u1)!), [u1, freshUser])

      // The migrated selection shows the most recently used legacy branch.
      const at = new Date(Date.now() + 1000)
      assert.equal(resolveSessionTip(tree, { entryId: merged.branchTips['edit-2'], at }), merged.branchTips['edit-2'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects branch files whose shared entries disagree', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-merge-conflict-'))
    try {
      const main = SessionManager.create(directory, directory)
      const u1 = main.appendMessage(user('u1'))
      main.appendMessage(reply('a1'))
      const entries = await read(main.getSessionFile()!)
      const tampered = entries.map(entry => entry.id === u1 ? { ...entry, message: user('different') } : entry)
      assert.throws(() => mergeLegacyBranches([
        loadLegacyBranch({ branchId: 'main', fileEntries: entries }, directory),
        loadLegacyBranch({ branchId: 'edit-1', fileEntries: tampered }, directory),
      ]), SessionMergeError)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('caches parsed snapshots by file version and hands out isolated mutable copies', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-snapshot-'))
    try {
      const manager = SessionManager.create(directory, directory)
      manager.appendMessage(user('u1'))
      const a1 = manager.appendMessage(reply('a1'))
      const file = manager.getSessionFile()!
      const first = loadSessionSnapshot(file)!
      assert.equal(loadSessionSnapshot(file), first)
      const copy = cloneSnapshot(first, directory, a1)
      copy.appendMessage(user('in memory only'))
      assert.equal(first.getEntries().length, 2)
      assert.equal(copy.isPersisted(), false)
      await tick()
      manager.appendMessage(user('u2'))
      const second = loadSessionSnapshot(file)!
      assert.notEqual(second, first)
      assert.equal(second.getEntries().length, 3)
      assert.equal(loadSessionSnapshot(join(directory, 'missing.jsonl')), null)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
