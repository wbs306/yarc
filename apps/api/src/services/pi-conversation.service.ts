/**
 * PiConversationService - display projection of a conversation's Pi session.
 *
 * A conversation owns one Pi session JSONL (see PiSessionStore). Edits,
 * failed-turn retries and tree navigation are sibling branches inside that
 * file; this service projects the active path into display messages and
 * exposes the sibling user turns at each position as "variants".
 */

import type { ChatEvent, ChatStreamReplayState } from '@yarc/shared'
import {
  type SessionEntry,
  type SessionMessageEntry,
  type CompactionEntry,
  type BranchSummaryEntry,
  type SessionManager,
} from '@earendil-works/pi-coding-agent'
import { piSessionStore, resolveSessionTip } from './pi-session-store.js'

// Types from pi-ai (re-defined locally to avoid import issues)
type StopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' | 'pending'

// ── Types ────────────────────────────────────────────────────────────────────

/** Sibling user turns at one position of the conversation tree. */
export interface MessageVariants {
  /** Position of the displayed turn in `entryIds` (0-based). */
  index: number
  total: number
  /** Sibling user entry IDs in chronological order. */
  entryIds: string[]
}

export interface ConversationMessage {
  id: string
  parentId: string | null
  role: 'user' | 'assistant' | 'system' | 'toolResult'
  content: string
  thinking?: string
  toolCalls?: Array<{
    id: string
    name: string
    input: Record<string, any>
    result?: string
    isError?: boolean
    searchResults?: Record<string, unknown>
  }>
  segments?: Array<{
    type: 'text' | 'tool' | 'error' | 'thinking' | 'compaction' | 'branch_summary'
    text?: string
    toolCallId?: string
  }>
  context?: {
    paperId?: string
    pageNumber?: number
    selectedText?: string
    temporaryPdf?: boolean
    documentTitle?: string
    currentResource?:
      | { type: 'paper'; paperId: string; title: string }
      | { type: 'file'; path: string; name?: string; projectId?: string }
    injected?: Array<{ type: 'paper' | 'file' | 'category' | 'search' | 'other'; label: string; detail?: string }>
    raw?: string
  }
  variants?: MessageVariants
  // Pi 独有元数据
  model?: string
  provider?: string
  usage?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
    cost: {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      total: number
    }
  }
  stopReason?: StopReason
  responseId?: string
  errorMessage?: string
  // 状态标记
  isCompaction?: boolean
  compactionSummary?: string
  isBranchSummary?: boolean
  branchSummary?: string
  branchSummaryLabel?: string
  isError?: boolean
  timestamp: string
}

export interface ConversationView {
  messages: ConversationMessage[]
  /** Thinking level recorded on the active path, if any. */
  thinkingLevel: string | null
}

export class ConversationEntryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationEntryError'
  }
}

// ── Tree helpers ─────────────────────────────────────────────────────────────

const ROOT_KEY = '\u0000root'

const isUserMessage = (entry: SessionEntry | undefined): entry is SessionMessageEntry =>
  entry?.type === 'message' && (entry as SessionMessageEntry).message.role === 'user'

/**
 * Entries that define a conversational position. Setup and bookkeeping
 * entries (model/thinking changes, labels, custom state, tool results, context
 * edits) are skipped, so an edited turn preceded by a new model_change still
 * counts as a sibling of the original turn. Summaries are positions of their
 * own: a turn written after a context summary is not a variant of the
 * abandoned path's turn.
 */
const isPositionEntry = (entry: SessionEntry) => {
  if (entry.type === 'compaction' || entry.type === 'branch_summary') return true
  if (entry.type !== 'message') return false
  const role = (entry as SessionMessageEntry).message.role
  return role === 'user' || role === 'assistant'
}

const variantIndexCache = new WeakMap<SessionManager, { groupOf: Map<string, string>; groups: Map<string, string[]> }>()

/** Group every user entry by its nearest position ancestor. */
export const buildVariantIndex = (manager: SessionManager) => {
  const cached = variantIndexCache.get(manager)
  if (cached) return cached
  // Memo: non-position entry id -> its nearest position ancestor (or ROOT_KEY).
  const positionParent = new Map<string, string>()
  const resolvePositionParent = (entry: SessionEntry): string => {
    const chain: string[] = []
    let parentId = entry.parentId
    let result = ROOT_KEY
    while (parentId) {
      const parent = manager.getEntry(parentId)
      if (!parent) break
      if (isPositionEntry(parent)) { result = parent.id; break }
      const known = positionParent.get(parent.id)
      if (known !== undefined) { result = known; break }
      chain.push(parent.id)
      parentId = parent.parentId
    }
    for (const id of chain) positionParent.set(id, result)
    return result
  }

  const groupOf = new Map<string, string>()
  const groups = new Map<string, string[]>()
  for (const entry of manager.getEntries()) {
    if (!isUserMessage(entry)) continue
    const key = resolvePositionParent(entry)
    groupOf.set(entry.id, key)
    const group = groups.get(key)
    if (group) group.push(entry.id)
    else groups.set(key, [entry.id])
  }
  const index = { groupOf, groups }
  variantIndexCache.set(manager, index)
  return index
}

export const getMessageVariants = (manager: SessionManager, userEntryId: string): MessageVariants | undefined => {
  const { groupOf, groups } = buildVariantIndex(manager)
  const key = groupOf.get(userEntryId)
  const group = key === undefined ? undefined : groups.get(key)
  if (!group || group.length < 2) return undefined
  return { index: group.indexOf(userEntryId), total: group.length, entryIds: [...group] }
}

const thinkingLevelOnPath = (path: SessionEntry[]): string | null => {
  for (let index = path.length - 1; index >= 0; index--) {
    const entry = path[index] as any
    if (entry.type === 'thinking_level_change' && typeof entry.thinkingLevel === 'string') return entry.thinkingLevel
  }
  return null
}

// ── Service ──────────────────────────────────────────────────────────────────

export class PiConversationService {

  /** Active-path display messages plus the path's thinking level. */
  async getView(conversationId: string): Promise<ConversationView> {
    const view = await piSessionStore.read(conversationId)
    if (!view?.tipId) return { messages: [], thinkingLevel: null }
    const path = view.manager.getBranch(view.tipId)
    return {
      messages: this.entriesToMessages(path, view.manager),
      thinkingLevel: thinkingLevelOnPath(path),
    }
  }

  async getMessages(conversationId: string): Promise<ConversationMessage[]> {
    return (await this.getView(conversationId)).messages
  }

  /**
   * Explicitly select a path. Selecting a user variant continues from the
   * newest entry below it, so the database only records the choice itself.
   */
  async selectEntry(conversationId: string, entryId: string): Promise<{ tipId: string | null }> {
    const view = await piSessionStore.read(conversationId)
    if (!view?.manager.getEntry(entryId)) throw new ConversationEntryError(`Entry not found: ${entryId}`)
    const at = new Date()
    await piSessionStore.setSelection(conversationId, entryId, at)
    return { tipId: resolveSessionTip(view.manager, { entryId, at }) }
  }

  /**
   * Validate an edit target. Editing a user turn re-prompts from its parent in
   * the same session file, creating a sibling branch (see the Runtime Worker's
   * replaceUserEntryId handling).
   */
  async prepareUserTurnReplacement(conversationId: string, userEntryId: string): Promise<{ parentEntryId: string | null }> {
    const view = await piSessionStore.read(conversationId)
    const entry = view?.manager.getEntry(userEntryId)
    if (!entry) throw new ConversationEntryError(`Entry not found: ${userEntryId}`)
    if (!isUserMessage(entry)) throw new ConversationEntryError(`Only user messages can be edited: ${userEntryId}`)
    return { parentEntryId: entry.parentId }
  }

  async prepareFailedTurnRetry(
    conversationId: string,
    userEntryId: string
  ): Promise<{ parentEntryId: string | null; prompt: string; content: string }> {
    const view = await piSessionStore.read(conversationId)
    if (!view?.tipId) throw new ConversationEntryError('Session file not found')

    const branch = view.manager.getBranch(view.tipId)
    const userIndex = branch.findIndex(entry => entry.id === userEntryId)
    if (userIndex < 0) throw new ConversationEntryError(`Entry not found on active path: ${userEntryId}`)

    const userEntry = branch[userIndex]
    if (!isUserMessage(userEntry)) throw new ConversationEntryError(`Only user messages can be retried: ${userEntryId}`)

    const laterEntries = branch.slice(userIndex + 1)
    if (laterEntries.some(entry => isUserMessage(entry))) {
      throw new ConversationEntryError('Only the latest user turn can be retried')
    }

    const finalAssistant = [...laterEntries]
      .reverse()
      .find((entry): entry is SessionMessageEntry => entry.type === 'message' && entry.message.role === 'assistant')
    const assistantMessage = finalAssistant?.message as any
    const failed = assistantMessage
      && (assistantMessage.stopReason === 'error'
        || assistantMessage.stopReason === 'aborted'
        || !!assistantMessage.errorMessage)
    if (!failed) throw new ConversationEntryError('Only a failed turn can be retried')

    const prompt = this.extractUserContent(userEntry.message)
    if (!prompt) throw new ConversationEntryError('Cannot retry an empty user message')

    return {
      parentEntryId: userEntry.parentId,
      prompt,
      content: this.parseInjectedContext(prompt).content,
    }
  }

  /**
   * A run can survive context_compact/tree navigation. Its buffered events still
   * include messages committed on the old path, which must not be replayed below
   * the new path's summary. Only exclude verified off-path commits: a descendant
   * of the tip may simply be newer than this read.
   */
  async getStreamReplayState(conversationId: string, events: readonly unknown[]): Promise<ChatStreamReplayState> {
    const commits = events.filter((event): event is Extract<ChatEvent, { type: 'pi_user_entry' | 'pi_assistant_entry' }> => {
      if (!event || typeof event !== 'object') return false
      const candidate = event as Record<string, unknown>
      return (candidate.type === 'pi_user_entry' || candidate.type === 'pi_assistant_entry')
        && candidate.conversationId === conversationId
        && typeof candidate.messageId === 'string'
        && typeof candidate.entryId === 'string'
        && typeof candidate.sessionFile === 'string'
    })
    if (!commits.length) return { excludedMessageIds: [] }

    try {
      const view = await piSessionStore.read(conversationId)
      if (!view?.tipId) return { excludedMessageIds: [] }
      const { manager, tipId, sessionFile } = view
      const activeIds = new Set(manager.getBranch(tipId).map(entry => entry.id))
      const excludedMessageIds = commits.filter(event => {
        if (event.sessionFile !== sessionFile || activeIds.has(event.entryId) || !manager.getEntry(event.entryId)) return false
        return !manager.getBranch(event.entryId).some(entry => entry.id === tipId)
      }).map(event => event.messageId)
      return { excludedMessageIds: [...new Set(excludedMessageIds)] }
    } catch {
      // An unreadable/missing Session is not evidence that messages are obsolete.
      return { excludedMessageIds: [] }
    }
  }

  // ── Entry to Message Conversion ─────────────────────────────────────────

  /**
   * Convert active-path entries to ConversationMessage array. `manager` is the
   * whole session tree, used to attach sibling variants to user turns.
   */
  entriesToMessages(entries: SessionEntry[], manager?: SessionManager): ConversationMessage[] {
    const messages: ConversationMessage[] = []
    const toolResultMap = new Map<string, { text: string; details?: unknown }>() // toolCallId -> result

    // First pass: collect tool results
    for (const entry of entries) {
      if (entry.type === 'message') {
        const msg = (entry as SessionMessageEntry).message
        if (msg.role === 'toolResult') {
          const toolResult = msg as any
          const resultText = this.extractToolResultContent(toolResult)
          toolResultMap.set(toolResult.toolCallId, { text: resultText, details: toolResult.details })
        }
      }
    }

    // Second pass: convert messages
    for (const entry of entries) {
      const message = this.entryToMessage(entry, toolResultMap)
      if (!message) continue
      if (message.role === 'user' && manager) {
        const variants = getMessageVariants(manager, message.id)
        if (variants) message.variants = variants
      }
      messages.push(message)
    }

    // Pi keeps provider-error assistant entries from every automatic retry in
    // JSONL even though it removes them from the active agent context. Hide an
    // error when a later assistant exists before the next user; this removes
    // intermediate retry failures and keeps only the final failure when all
    // retries are exhausted.
    return messages.filter((message, index) => {
      if (message.role !== 'assistant' || !message.isError) return true
      for (let next = index + 1; next < messages.length; next++) {
        if (messages[next].role === 'user') break
        if (messages[next].role === 'assistant') return false
      }
      return true
    })
  }


  /**
   * Convert a single entry to ConversationMessage.
   */
  private entryToMessage(
    entry: SessionEntry,
    toolResultMap: Map<string, { text: string; details?: unknown }>
  ): ConversationMessage | null {
    // Handle compaction entries
    if (entry.type === 'compaction') {
      const compaction = entry as CompactionEntry
      return {
        id: entry.id,
        parentId: entry.parentId,
        role: 'system',
        content: '',
        isCompaction: true,
        compactionSummary: compaction.summary,
        segments: [{ type: 'compaction', text: compaction.summary }],
        timestamp: entry.timestamp,
      }
    }

    if (entry.type === 'branch_summary') {
      const summary = entry as BranchSummaryEntry
      return {
        id: entry.id,
        parentId: entry.parentId,
        role: 'system',
        content: '',
        isBranchSummary: true,
        branchSummary: summary.summary,
        branchSummaryLabel: typeof (summary.details as any)?.label === 'string' ? (summary.details as any).label : undefined,
        segments: [{ type: 'branch_summary', text: summary.summary }],
        timestamp: entry.timestamp,
      }
    }

    // Handle custom entries (context)
    if (entry.type === 'custom' && entry.customType === 'yarc-context') {
      // Context is attached to the next message
      return null
    }

    // Handle message entries
    if (entry.type !== 'message') return null

    const msgEntry = entry as SessionMessageEntry
    const msg = msgEntry.message

    // Handle user messages
    if (msg.role === 'user') {
      const userMsg = msg as any
      const content = this.extractUserContent(userMsg)
      const parsed = this.parseInjectedContext(content)
      return {
        id: msgEntry.id,
        parentId: msgEntry.parentId,
        role: 'user',
        content: parsed.content,
        context: parsed.context,
        timestamp: msgEntry.timestamp,
      }
    }

    // Handle assistant messages
    if (msg.role === 'assistant') {
      return this.convertAssistantMessage(msgEntry, toolResultMap)
    }

    // Handle tool result messages (skip, they're attached to assistant messages)
    if (msg.role === 'toolResult') {
      return null
    }

    return null
  }

  /**
   * Convert assistant message to ConversationMessage.
   */
  private convertAssistantMessage(
    msgEntry: SessionMessageEntry,
    toolResultMap: Map<string, { text: string; details?: unknown }>
  ): ConversationMessage {
    const msg = msgEntry.message as any

    let textContent = ''
    let thinkingContent = ''
    const toolCalls: ConversationMessage['toolCalls'] = []
    const segments: ConversationMessage['segments'] = []

    for (const block of msg.content) {
      if (block.type === 'text') {
        textContent += block.text
        segments.push({ type: 'text', text: block.text })
      } else if (block.type === 'thinking') {
        thinkingContent += block.thinking
        segments.push({ type: 'thinking', text: block.thinking })
      } else if (block.type === 'toolCall') {
        const toolCall: NonNullable<ConversationMessage['toolCalls']>[number] = {
          id: block.id,
          name: block.name,
          input: block.arguments,
          result: toolResultMap.get(block.id)?.text,
        }
        if (block.name === 'yarc_search_papers') {
          const details = toolResultMap.get(block.id)?.details as Record<string, any> | undefined
          if ((details?.action === 'search' || !details?.action) && Array.isArray(details?.papers)) toolCall.searchResults = {
            toolCallId: block.id,
            query: String(details.query || block.arguments?.query || ''),
            source: details.source || block.arguments?.source || 'semantic_scholar',
            field: details.field || block.arguments?.field || 'all',
            page: Number(details.page || block.arguments?.page || 1),
            limit: Number(details.limit || block.arguments?.limit || details.papers.length || 20),
            total: Number(details.total || details.papers.length || 0),
            totalPages: Number(details.totalPages || 0),
            hasNextPage: Boolean(details.hasNextPage || false),
            nextPage: details.nextPage ?? null,
            papers: details.papers,
            earlyAccess: Boolean(details.earlyAccess || block.arguments?.earlyAccess || false),
            publication: details.publication || block.arguments?.publication,
          }
        }
        toolCalls.push(toolCall)
        segments.push({ type: 'tool', toolCallId: block.id })
      }
    }

    // Aborted assistant turns are persisted by Pi without always carrying an
    // errorMessage. Keep them visible after a branch reload instead of
    // replacing the live `Request aborted` event with an empty message.
    const errorMessage = msg.errorMessage || (msg.stopReason === 'aborted' ? 'Request aborted' : undefined)
    const isError = msg.stopReason === 'error' || msg.stopReason === 'aborted' || !!errorMessage
    if (isError && errorMessage) {
      segments.push({ type: 'error', text: errorMessage })
    }

    return {
      id: msgEntry.id,
      parentId: msgEntry.parentId,
      role: 'assistant',
      content: textContent,
      thinking: thinkingContent || undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      segments: segments.length ? segments : undefined,
      model: msg.model,
      provider: msg.provider,
      usage: msg.usage,
      stopReason: msg.stopReason,
      responseId: msg.responseId,
      errorMessage,
      isError,
      timestamp: msgEntry.timestamp,
    }
  }

  /**
   * Extract text content from user message.
   */
  private extractUserContent(msg: any): string {
    if (typeof msg.content === 'string') {
      return msg.content
    }
    if (!Array.isArray(msg.content)) return ''
    return msg.content
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text || '')
      .join('')
  }

  private parseInjectedContext(content: string): { content: string; context?: ConversationMessage['context'] } {
    const match = content.match(/^\[context\]\n([\s\S]*?)\n\[\/context\]\n*\n?([\s\S]*)$/)
    if (!match) return { content }

    const raw = match[1].trim()
    const injected = raw
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        if (line.startsWith('ref_paper: ')) return { type: 'paper' as const, label: line.replace(/^ref_paper:\s*/, '') }
        if (line.startsWith('file: ')) return { type: 'file' as const, label: line.replace(/^file:\s*/, '') }
        if (line.startsWith('category: ')) return { type: 'category' as const, label: line.replace(/^category:\s*/, '') }
        if (line.startsWith('search: ')) return { type: 'search' as const, label: line.replace(/^search:\s*/, '') }
        return { type: 'other' as const, label: line }
      })

    return {
      content: match[2] || '',
      context: raw ? { injected, raw } : undefined,
    }
  }

  /**
   * Extract tool result content.
   */
  private extractToolResultContent(msg: any): string {
    if (!Array.isArray(msg.content)) return ''
    return msg.content
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text || '')
      .join('')
  }
}

// Singleton instance
export const piConversationService = new PiConversationService()
