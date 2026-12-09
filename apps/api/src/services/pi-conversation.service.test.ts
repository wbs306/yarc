import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { restoreSessionLeaf } from '../lib/pi-session-leaf.js'
import { PiConversationService, buildVariantIndex, type ConversationMessage } from './pi-conversation.service.js'
import { piSessionStore, resolveSessionTip, type PiSessionRef } from './pi-session-store.js'

const timestamp = '2026-01-01T00:00:00.000Z'
const userEntry = (id: string, parentId: string | null, text: string) => ({
  type: 'message',
  id,
  parentId,
  timestamp,
  message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 },
})
const assistantEntry = (
  id: string,
  parentId: string | null,
  stopReason: 'stop' | 'error',
  errorMessage?: string
) => ({
  type: 'message',
  id,
  parentId,
  timestamp,
  message: {
    role: 'assistant',
    content: stopReason === 'stop' ? [{ type: 'text', text: 'ok' }] : [],
    stopReason,
    errorMessage,
    timestamp: 1,
  },
})
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }) as any
const reply = (text = 'ok', stopReason = 'stop') => ({
  role: 'assistant',
  content: text ? [{ type: 'text', text }] : [],
  stopReason,
  ...(stopReason === 'error' ? { errorMessage: '500 Internal Server Error' } : {}),
  timestamp: 1,
}) as any

/** Entries get millisecond timestamps; keep successive appends strictly ordered. */
const tick = () => new Promise(resolveTick => setTimeout(resolveTick, 3))

const originalGetRef = piSessionStore.getRef.bind(piSessionStore)
const useSession = (sessionFile: string, selection: { entryId: string; at: Date } | null = null) => {
  piSessionStore.getRef = async (conversationId: string): Promise<PiSessionRef> => ({
    conversationId,
    sessionFile,
    selectedEntryId: selection?.entryId || null,
    selectedAt: selection?.at || null,
  })
}

/** A new Pi session as created by createAgentSession: setup entries precede the first prompt. */
const createRealisticSession = (directory: string) => {
  const manager = SessionManager.create(directory, directory)
  manager.appendModelChange('openai', 'model-a')
  manager.appendThinkingLevelChange('medium')
  return manager
}

afterEach(() => { piSessionStore.getRef = originalGetRef })

describe('PiConversationService session projection', () => {
  it('hides retry errors superseded in the same user turn', () => {
    const service = new PiConversationService()
    const successfulRetry = service.entriesToMessages([
      userEntry('user-1', null, 'question'),
      assistantEntry('error-1', 'user-1', 'error', 'temporary failure'),
      assistantEntry('error-2', 'error-1', 'error', 'temporary failure 2'),
      assistantEntry('success-1', 'error-2', 'stop'),
    ] as any)
    assert.deepEqual(successfulRetry.map(message => message.id), ['user-1', 'success-1'])

    const exhaustedRetry = service.entriesToMessages([
      userEntry('user-2', null, 'question'),
      assistantEntry('error-3', 'user-2', 'error', 'first failure'),
      assistantEntry('error-4', 'error-3', 'error', 'final failure'),
    ] as any)
    assert.deepEqual(exhaustedRetry.map(message => message.id), ['user-2', 'error-4'])
  })

  it('preserves raw display history when Pi edits model context', () => {
    const manager = SessionManager.inMemory(process.cwd())
    const omitted = manager.appendMessage({ role: 'user', content: 'original first', timestamp: 1 })
    const replaced = manager.appendMessage({ role: 'user', content: 'original second', timestamp: 2 })
    manager.appendContextEdit(omitted, null)
    manager.appendContextEdit(replaced, { content: 'model-only replacement' })

    const service = new PiConversationService()
    const displayed = service.entriesToMessages(manager.getBranch())
    assert.deepEqual(displayed.map((message: ConversationMessage) => message.content), ['original first', 'original second'])
    assert.deepEqual(manager.buildSessionContext().messages.map(message => message.role === 'user' ? message.content : undefined), ['model-only replacement'])
  })

  it('treats edits of the first and later turns as sibling variants inside one file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-variants-'))
    try {
      const manager = createRealisticSession(directory)
      const firstUser = manager.appendMessage(user('first'))
      manager.appendMessage(reply('first reply'))
      const secondUser = manager.appendMessage(user('second'))
      manager.appendMessage(reply('second reply'))
      await tick()

      // Edit the first turn: navigateTree(user) lands on its parent (a setup
      // entry here), and a model switch adds a model_change before the prompt.
      manager.branch(manager.getEntry(firstUser)!.parentId!)
      manager.appendModelChange('openai', 'model-b')
      const editedFirst = manager.appendMessage(user('first, edited'))
      manager.appendMessage(reply('edited reply'))
      await tick()
      // Edit the second turn of the original path.
      manager.branch(manager.getEntry(secondUser)!.parentId!)
      const editedSecond = manager.appendMessage(user('second, edited'))
      const latest = manager.appendMessage(reply('latest'))

      const index = buildVariantIndex(manager)
      assert.deepEqual(index.groups.get(index.groupOf.get(firstUser)!), [firstUser, editedFirst])
      assert.deepEqual(index.groups.get(index.groupOf.get(secondUser)!), [secondUser, editedSecond])

      useSession(manager.getSessionFile()!)
      const service = new PiConversationService()
      const view = await service.getView('conversation-1')
      assert.equal(view.messages.at(-1)?.id, latest)
      const shownSecond = view.messages.find(message => message.id === editedSecond)
      assert.deepEqual(shownSecond?.variants, { index: 1, total: 2, entryIds: [secondUser, editedSecond] })
      const shownFirst = view.messages.find(message => message.id === firstUser)
      assert.deepEqual(shownFirst?.variants, { index: 0, total: 2, entryIds: [firstUser, editedFirst] })
      assert.equal(view.thinkingLevel, 'medium')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('does not present a turn after a context summary as a variant of the abandoned path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-summary-variants-'))
    try {
      const manager = createRealisticSession(directory)
      const root = manager.appendMessage(user('prefix'))
      const rootReply = manager.appendMessage(reply())
      const abandoned = manager.appendMessage(user('abandoned'))
      manager.appendMessage(reply())
      const summary = manager.branchWithSummary(rootReply, 'handoff summary')
      manager.branch(summary)
      const continued = manager.appendMessage(user('continued'))
      const index = buildVariantIndex(manager)
      assert.notEqual(index.groupOf.get(abandoned), index.groupOf.get(continued))
      assert.equal(index.groups.get(index.groupOf.get(root)!)?.length, 1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('resolves the active tip as the newest event, or below a newer explicit selection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-tip-'))
    try {
      const manager = createRealisticSession(directory)
      const firstUser = manager.appendMessage(user('first'))
      const firstReply = manager.appendMessage(reply())
      await tick()
      manager.branch(manager.getEntry(firstUser)!.parentId!)
      manager.appendMessage(user('edited'))
      const editedReply = manager.appendMessage(reply())
      await tick()

      assert.equal(resolveSessionTip(manager, null), editedReply)
      // Selecting the original variant continues from the newest entry below it.
      const selectedAt = new Date()
      assert.equal(resolveSessionTip(manager, { entryId: firstUser, at: selectedAt }), firstReply)
      await tick()
      // A later append (the Runtime continued) wins over the older selection.
      manager.branch(firstReply)
      const continued = manager.appendMessage(user('continue original'))
      assert.equal(resolveSessionTip(manager, { entryId: firstUser, at: selectedAt }), continued)
      // An unknown selection falls back to the newest entry.
      assert.equal(resolveSessionTip(manager, { entryId: 'missing', at: new Date() }), continued)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('restores a selected leaf even when later off-path entries exist', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-session-leaf-'))
    try {
      const manager = SessionManager.create(directory, directory)
      const root = manager.appendMessage({ role: 'user', content: 'root', timestamp: 1 } as any)
      const active = manager.appendMessage(reply('active'))
      manager.branch(root)
      manager.appendMessage(reply('off path'))

      const reopened = SessionManager.open(manager.getSessionFile()!, directory, directory)
      assert.notEqual(reopened.getLeafId(), active)
      assert.equal(restoreSessionLeaf(reopened, active), true)
      assert.deepEqual(reopened.getBranch().map(entry => entry.id), [root, active])
      assert.equal(restoreSessionLeaf(reopened, 'missing'), false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('selects a variant and validates the entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-select-'))
    try {
      const manager = createRealisticSession(directory)
      const firstUser = manager.appendMessage(user('first'))
      const firstReply = manager.appendMessage(reply())
      await tick()
      manager.branch(manager.getEntry(firstUser)!.parentId!)
      manager.appendMessage(user('edited'))
      manager.appendMessage(reply())
      await tick()
      useSession(manager.getSessionFile()!)
      const saved: Array<[string, string | null]> = []
      const originalSetSelection = piSessionStore.setSelection.bind(piSessionStore)
      piSessionStore.setSelection = async (conversationId: string, entryId: string | null) => { saved.push([conversationId, entryId]) }
      try {
        const service = new PiConversationService()
        const { tipId } = await service.selectEntry('conversation-1', firstUser)
        assert.equal(tipId, firstReply)
        assert.deepEqual(saved, [['conversation-1', firstUser]])
        await assert.rejects(service.selectEntry('conversation-1', 'missing'), /Entry not found/)
      } finally {
        piSessionStore.setSelection = originalSetSelection
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('excludes replay commits abandoned by context_compact but keeps newer descendants of the tip', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-compact-replay-'))
    try {
      const manager = SessionManager.create(directory, directory)
      const root = manager.appendMessage({ role: 'user', content: 'prefix', timestamp: 1 })
      const oldUser = manager.appendMessage({ role: 'user', content: 'compact and continue', timestamp: 2 })
      const oldAssistant = manager.appendMessage(reply())
      const summary = manager.branchWithSummary(root, 'handoff summary')
      manager.branch(summary)
      const after = manager.appendMessage(reply())
      const sessionFile = manager.getSessionFile()!
      useSession(sessionFile)
      const service = new PiConversationService()
      const state = await service.getStreamReplayState('conversation-1', [
        { type: 'pi_user_entry', conversationId: 'conversation-1', messageId: 'old-user', entryId: oldUser, sessionFile },
        ...[
          ['old-assistant', oldAssistant], ['after', after], ['unknown', 'missing-entry'],
        ].map(([messageId, entryId]) => ({
          type: 'pi_assistant_entry' as const, conversationId: 'conversation-1', messageId, entryId, sessionFile,
        })),
        { type: 'pi_assistant_entry', conversationId: 'conversation-1', messageId: 'other-session', entryId: oldAssistant, sessionFile: '/other/session.jsonl' },
      ])
      assert.deepEqual(state.excludedMessageIds, ['old-user', 'old-assistant'])
      assert.deepEqual((await service.getMessages('conversation-1')).map(message => message.id), [root, summary, after])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps pre-compact messages in chronological order for ordinary Pi compaction', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-native-compact-'))
    try {
      const manager = SessionManager.create(directory, directory)
      const root = manager.appendMessage({ role: 'user', content: 'question', timestamp: 1 })
      const before = manager.appendMessage(reply())
      const compact = manager.appendCompaction('summary', before, 1000)
      const after = manager.appendMessage(reply())
      const sessionFile = manager.getSessionFile()!
      useSession(sessionFile)
      const service = new PiConversationService()
      const messages = await service.getMessages('conversation-1')
      assert.deepEqual(messages.map(message => message.id), [root, before, compact, after])
      assert.equal(messages[2].isCompaction, true)
      const replay = await service.getStreamReplayState('conversation-1', [
        { type: 'pi_assistant_entry', conversationId: 'conversation-1', messageId: 'before', entryId: before, sessionFile },
      ])
      assert.deepEqual(replay.excludedMessageIds, [])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('prepares a retry of the latest failed turn on the selected path, not the physical leaf', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-failed-retry-'))
    try {
      const manager = createRealisticSession(directory)
      const earlierUserId = manager.appendMessage(user('earlier'))
      const earlierReply = manager.appendMessage(reply())
      const prompt = '[context]\nfile: notes.md\n[/context]\n\nretry this request'
      const failedUserId = manager.appendMessage(user(prompt))
      const failedReply = manager.appendMessage(reply('', 'error'))
      await tick()
      // Tree navigation without a summary: a newer off-path turn, then the
      // user selects the failed path again (recorded as an explicit selection).
      manager.branch(earlierReply)
      manager.appendMessage(user('other path'))
      manager.appendMessage(reply())
      await tick()
      useSession(manager.getSessionFile()!, { entryId: failedReply, at: new Date() })

      const service = new PiConversationService()
      const retry = await service.prepareFailedTurnRetry('conversation-1', failedUserId)
      assert.equal(retry.parentEntryId, manager.getEntry(failedUserId)?.parentId)
      assert.equal(retry.prompt, prompt)
      assert.equal(retry.content, 'retry this request')
      await assert.rejects(service.prepareFailedTurnRetry('conversation-1', earlierUserId), /latest user turn/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects retrying a successful turn and editing non-user entries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'yarc-success-retry-'))
    try {
      const manager = createRealisticSession(directory)
      const userId = manager.appendMessage(user('question'))
      const assistantId = manager.appendMessage(reply('answer'))
      useSession(manager.getSessionFile()!)
      const service = new PiConversationService()
      await assert.rejects(service.prepareFailedTurnRetry('conversation-1', userId), /failed turn/)
      await assert.rejects(service.prepareUserTurnReplacement('conversation-1', assistantId), /Only user messages/)
      assert.deepEqual(await service.prepareUserTurnReplacement('conversation-1', userId), {
        parentEntryId: manager.getEntry(userId)?.parentId,
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
