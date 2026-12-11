import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useApi } from '@/composables/useApi'
import { createClientId } from '@/lib/id'
import { notifyInBackground } from '@/lib/desktop-notifications'
import { STREAM_DRAIN_MS, safeRevealEnd, streamRevealCount } from '@/lib/stream-pacing'
import { yieldToMain } from '@/lib/yield-to-main'
import { parseChatFileReferences, type ChatFileReferences, type ChatThinkingLevel, type ConversationModelSettings, type CurrentChatResource, type PiExtensionCommandInfo, type PiTuiSurfaceState, type ThinkingLevel } from '@yarc/shared'

type ReferenceCheck = (refs: ChatFileReferences, projectId: string | null, stillCurrent: () => boolean) => Promise<false | { currentResource?: CurrentChatResource }>

export interface ChatSegment { type: 'text' | 'thinking' | 'tool' | 'error' | 'compaction' | 'branch_summary'; text?: string; toolCallId?: string }
export interface Message {
  id: string; conversationId: string; branchId?: string | null; parentId?: string | null
  role: 'user' | 'assistant' | 'system'; content: string; toolCalls: any[] | null
  metadata: Record<string, any> & { segments?: ChatSegment[] }; createdAt: string
}
export interface Conversation { id: string; paperId: string | null; projectId: string | null; title: string; model: string | null; modelSettings?: ConversationModelSettings | null; createdAt: string; updatedAt: string }
export interface ModelInfo { id: string; name: string; provider: string; model?: string; reasoning?: boolean; images?: boolean; contextWindow?: string; maxTokens?: string; thinkingLevels?: string[]; source?: string }
/** Sibling user turns at one position of the conversation tree (from the API). */
export interface MessageVariants { index: number; total: number; entryIds: string[] }
interface ConversationHistory { messages: Message[]; thinkingLevel: string | null }
interface ConversationHistoryPreload {
  conversationId: string
  history: Promise<ConversationHistory | null>
}
/**
 * A conversation owns one Pi session whose branches (edits, retries, /tree)
 * live inside it; the server returns the active path. The runtime key and the
 * message cache still carry this constant view id.
 */
export const SESSION_VIEW_ID = 'main'
// Replaying a buffered run on reconnect: the longest stretch of main-thread
// work before yielding to the page, and how often the clock is consulted.
const REPLAY_SLICE_MS = 24
const REPLAY_SLICE_CHECK_EVENTS = 64
export type AgentInteractionKind = 'confirm' | 'select' | 'input' | 'editor' | 'questionnaire' | 'notification'
export interface AgentInteractionRequest {
  type: 'agent_interaction_request'
  requestId: string
  conversationId: string
  branchId: string
  streamMessageId: string
  kind: AgentInteractionKind
  title?: string
  message?: string
  payload: unknown
  createdAt: string
  timeoutMs?: number
}
export interface AgentInteractionResponse {
  requestId: string
  action: 'submit' | 'cancel' | 'chat'
  value?: unknown
  clientId?: string
}
export interface BtwItem {
  id: string
  runId?: string
  conversationId: string
  branchId: string | null
  question: string
  answer: string
  thinking?: string
  loading: boolean
  error?: string
  cancelled?: boolean
  createdAt: string
}
export interface ContextUsageInfo { tokens: number | null; contextWindow: number; percent: number | null; model?: string }

const CONVERSATION_KEY = 'yarc-current-conversations'
const CONVERSATION_SCOPE_KEY = 'yarc-chat-scope'
const GLOBAL_CONVERSATION_SCOPE = '__global__'

const loadConversationScope = (): string | null => {
  try {
    const value = localStorage.getItem(CONVERSATION_SCOPE_KEY)
    return value && value !== GLOBAL_CONVERSATION_SCOPE ? value : null
  } catch {
    return null
  }
}

const saveConversationScope = (scope: string | null) => {
  try { localStorage.setItem(CONVERSATION_SCOPE_KEY, scope || GLOBAL_CONVERSATION_SCOPE) } catch {}
}

/** Keep one thinking card per interval bounded by tool calls. */
const mergeThinkingSegmentsByToolPhase = (segments: ChatSegment[]): ChatSegment[] => {
  const merged: ChatSegment[] = []
  let thinkingIndex = -1

  for (const segment of segments) {
    if (segment.type === 'tool') {
      merged.push({ ...segment })
      thinkingIndex = -1
      continue
    }
    if (segment.type !== 'thinking') {
      merged.push({ ...segment })
      continue
    }

    if (thinkingIndex >= 0) {
      const target = merged[thinkingIndex]
      const separator = thinkingIndex === merged.length - 1 ? '' : '\n\n'
      target.text = `${target.text || ''}${separator}${segment.text || ''}`
    } else {
      thinkingIndex = merged.length
      merged.push({ ...segment })
    }
  }

  return merged
}

export const useChatStore = defineStore('chat', () => {
  const api = useApi()

  // Core
  const conversations = ref<Conversation[]>([])
  const currentConvId = ref<string | null>(null)
  // The chat list is scoped to either the global workspace (null) or one project.
  // The scope is independent of the visible page (library, files, settings or a
  // project workspace) and is persisted so reloading keeps the selected chat.
  const conversationScope = ref<string | null>(loadConversationScope())
  const conversationWorkspaceProjectId = computed(() => {
    const selected = conversations.value.find(item => item.id === currentConvId.value)
    return selected ? selected.projectId || null : conversationScope.value
  })
  // Scope whose list is loaded or currently loading; undefined before the first fetch.
  let conversationListScope: string | null | undefined
  const models = ref<ModelInfo[]>([])
  const currentModel = ref('')
  const reasoningEffort = ref<ChatThinkingLevel>('off')
  const modelsError = ref('')
  const chatError = ref('')
  // True while a newly selected conversation's history is being fetched, so
  // the panel can show a skeleton instead of flashing the empty state.
  const historyLoading = ref(false)
  const pendingPrompt = ref('')
  const composerUpdate = ref<{ text: string; selectionStart: number; selectionEnd: number; revision: number } | null>(null)
  const currentContextUsage = ref<ContextUsageInfo | null>(null)

  // Session view: SESSION_VIEW_ID while a conversation is loaded, else null.
  const currentBranchId = ref<string | null>(null)
  const branchCache = ref<Map<string, Message[]>>(new Map())

  // Streaming
  const isStreaming = ref(false)
  const streamingConvId = ref<string | null>(null)
  const streamingMessageId = ref('')
  const streamingContent = ref('')
  const activeStreams = new Map<string, string>()
  const abortControllers = new Map<string, AbortController>()
  const streamEventSequences = new Map<string, number>()
  // Streamed text waiting to be revealed, per assistant message (see enqueue).
  type TextQueue = { buf: string; timer: number | null; frame: number | null; deadline: number; last: number }
  const textQueues = new Map<string, TextQueue>()
  const cancelTextQueue = (queued: TextQueue | undefined) => {
    if (!queued) return
    if (queued.timer !== null) window.clearTimeout(queued.timer)
    if (queued.frame !== null) window.cancelAnimationFrame(queued.frame)
    queued.timer = null
    queued.frame = null
  }
  // Reconnect replay maps temporary assistant IDs to canonical Pi entry IDs
  // mid-stream, but later tool events still reference the temporary ID.
  const assistantEntryAliases = new Map<string, string>()
  // A detached client socket must not cancel the server-owned producer. Keep a
  // marker so returning to the conversation can reconcile a stream that
  // finished while the conversation was off-screen.
  const detachedStreams = new Set<string>()
  const streamReconnectTimers = new Map<string, number>()
  // A conversation can have one producer but several short-lived browser
  // subscriptions. Tokens prevent a stale socket/finally handler from
  // clearing a newer subscription after a fast switch-away/switch-back.
  let streamConnectionSeq = 0
  const streamConnectionTokens = new Map<string, number>()
  let conversationSelectionSeq = 0
  let conversationFetchSeq = 0
  let variantSelectionSeq = 0

  // PDF context
  const pdfContext = ref<{
    paperId?: string
    pageNumber: number
    selectedText: string
    temporaryPdf?: boolean
    documentTitle?: string
  } | null>(null)

  // Agent web-native interactions (ask_user_question, future confirm/select/input)
  const interactions = ref<Record<string, AgentInteractionRequest>>({})
  const activeInteractionId = ref<string | null>(null)
  const hiddenInteractionIds = ref(new Set<string>())

  // UI Context bridge state (from Pi extensions via ctx.ui.*)
  const uiStatus = ref<Record<string, string>>({})
  const uiWidgets = ref<Record<string, { lines: string[]; placement: 'aboveEditor' | 'belowEditor'; surfaceId?: string }>>({})
  const uiFooterText = ref('')
  const uiFooterSurfaceId = ref('')
  const uiHeaderLines = ref<string[]>([])
  const uiHeaderSurfaceId = ref('')
  const uiTitle = ref('')
  const uiWorking = ref<{ message?: string; visible?: boolean; indicator?: { frames?: string[]; intervalMs?: number }; hiddenThinkingLabel?: string }>({})
  const toolsExpanded = ref(false)
  const runtimeCommands = ref<PiExtensionCommandInfo[]>([])
  const runtimeState = ref<'starting' | 'idle' | 'running' | 'reloading' | 'failed' | ''>('')
  const tuiSurfaces = ref<Record<string, PiTuiSurfaceState>>({})
  const runtimeClientId = createClientId()
  let composerRevision = 0

  // Subagent run tracking (real-time status from filesystem watcher)
  interface ActiveSubagentRun {
    runId: string
    messageId: string
    status: 'running' | 'completed' | 'failed'
    currentState?: string
    currentTool?: string
    result?: any
    summary?: string
    error?: string
  }
  const activeSubagentRuns = ref<Record<string, ActiveSubagentRun>>({})
  const SUBAGENT_RUN_ID_RE = /(?:\[)([a-zA-Z0-9_-]{6,})(?:\])|(?:run id|id|运行 ID)[:：]\s*([a-zA-Z0-9_-]{6,})/i

  const extractSubagentRunId = (tc: any): string | null => {
    if (tc?.name !== 'subagent') return null
    const result = String(tc?.result || '')
    const match = result.match(SUBAGENT_RUN_ID_RE)
    return match ? (match[1] || match[2]) : null
  }

  /** Scan current branch messages for subagent tool calls and register them for tracking. */
  const detectSubagentRuns = async () => {
    if (!currentConvId.value) return
    const msgs = branchCache.value.get(currentBranchId.value || '') || messages.value
    let detected = 0
    for (const msg of msgs) {
      if (!msg.toolCalls?.length) continue
      for (const tc of msg.toolCalls) {
        const runId = extractSubagentRunId(tc)
        if (!runId || activeSubagentRuns.value[runId]) continue
        try {
          const res = await api.trackSubagentRun(runId, {
            conversationId: currentConvId.value,
            messageId: msg.id,
            branchId: currentBranchId.value || undefined,
          })
          if (res.run) {
            activeSubagentRuns.value[runId] = {
              runId,
              messageId: msg.id,
              status: (res.run.status === 'complete' ? 'completed' : res.run.status) as 'running' | 'completed' | 'failed',
              currentState: res.run.currentState,
              result: res.run.result,
            }
            detected++
            // Clean up completed runs from tracking after a delay
            if (res.run.status !== 'running') {
              setTimeout(() => { delete activeSubagentRuns.value[runId] }, 30_000)
            }
          }
        } catch (err) {
          console.warn('[SubagentTrack] Failed to track run', runId, (err as Error).message)
        }
      }
    }
    if (detected) console.log(`[SubagentTrack] Detected ${detected} subagent run(s)`)
  }
  const activeInteraction = computed(() => {
    const current = activeInteractionId.value ? interactions.value[activeInteractionId.value] : null
    if (current && current.kind !== 'notification' && !hiddenInteractionIds.value.has(current.requestId)
      && (!currentConvId.value || current.conversationId === currentConvId.value)
      && (!currentBranchId.value || current.branchId === currentBranchId.value)) return current
    const candidates = Object.values(interactions.value)
      .filter((item) => item.kind !== 'notification' && !hiddenInteractionIds.value.has(item.requestId)
        && (!currentConvId.value || item.conversationId === currentConvId.value)
        && (!currentBranchId.value || item.branchId === currentBranchId.value))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    return candidates[0] || null
  })
  const notificationInteractions = computed(() => Object.values(interactions.value)
    .filter((item) => item.kind === 'notification'
      && (!currentConvId.value || item.conversationId === currentConvId.value)
      && (!currentBranchId.value || item.branchId === currentBranchId.value))
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()))

  // /btw side questions. These are intentionally separate from branch messages.
  const btwItems = ref<BtwItem[]>([])
  const btwPanelOpen = ref(false)

  // Track conversations created but never used (no messages sent)
  const pendingEmptyConvs = new Set<string>()

  // ── Computed ──────────────────────────────────────────────────────────

  const messages = computed<Message[]>(() => {
    if (!currentBranchId.value) return []
    return branchCache.value.get(currentBranchId.value) || []
  })

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Convert PiMessage from Pi JSONL to frontend Message format.
   */
  const convertPiMessage = (piMsg: any, convId: string, branchId?: string): Message => {
    // Preserve Pi's tool boundaries across canonical reloads while coalescing
    // repeated reasoning blocks within each tool phase into one display card.
    const segments: ChatSegment[] = mergeThinkingSegmentsByToolPhase(Array.isArray(piMsg.segments)
      ? piMsg.segments
          .filter((segment: any) => ['text', 'thinking', 'tool', 'error', 'compaction', 'branch_summary'].includes(segment?.type))
          .map((segment: any) => ({
            type: segment.type,
            ...(typeof segment.text === 'string' ? { text: segment.text } : {}),
            ...(typeof segment.toolCallId === 'string' ? { toolCallId: segment.toolCallId } : {}),
          }))
      : [])

    if (!segments.length && piMsg.content) segments.push({ type: 'text', text: piMsg.content })
    if (!segments.some(segment => segment.type === 'tool') && piMsg.toolCalls?.length) {
      for (const tc of piMsg.toolCalls) segments.push({ type: 'tool', toolCallId: tc.id })
    }

    const errorMessage = piMsg.errorMessage || (piMsg.stopReason === 'aborted' ? 'Request aborted' : undefined)
    const isError = !!piMsg.isError || piMsg.stopReason === 'error' || piMsg.stopReason === 'aborted' || !!errorMessage

    if (isError && errorMessage && !segments.some(segment => segment.type === 'error')) {
      segments.push({ type: 'error', text: errorMessage })
    }
    
    return {
      id: piMsg.id,
      conversationId: convId,
      branchId: branchId || null,
      parentId: piMsg.parentId || null,
      role: piMsg.role as 'user' | 'assistant' | 'system',
      content: piMsg.content || '',
      toolCalls: piMsg.toolCalls || null,
      metadata: {
        // Pi-specific rich metadata
        thinking: piMsg.thinking,  // Thinking is displayed separately in <details>
        segments: segments.length ? segments : undefined,
        citations: piMsg.citations,
        context: piMsg.context,
        model: piMsg.model,
        provider: piMsg.provider,
        usage: piMsg.usage,
        stopReason: piMsg.stopReason,
        responseId: piMsg.responseId,
        errorMessage,
        isError,
        isCompaction: piMsg.isCompaction,
        compactionSummary: piMsg.compactionSummary,
        isBranchSummary: piMsg.isBranchSummary,
        branchSummary: piMsg.branchSummary,
        branchSummaryLabel: piMsg.branchSummaryLabel,
        variants: piMsg.variants as MessageVariants | undefined,
        streamStatus: 'completed',
      },
      createdAt: piMsg.timestamp,
    }
  }

  const cloneMessage = (msg: Message): Message => ({
    ...msg,
    metadata: {
      ...(msg.metadata || {}),
      segments: Array.isArray(msg.metadata?.segments)
        ? msg.metadata.segments.map(seg => ({ ...seg }))
        : msg.metadata?.segments,
    },
    toolCalls: Array.isArray(msg.toolCalls)
      ? msg.toolCalls.map((tc: any) => ({ ...tc }))
      : msg.toolCalls,
  })

  const cloneMessages = (msgs: Message[]) => msgs.map(cloneMessage)

  const reconcilePendingUserMessage = (messages: Message[], pendingUser: Message) => {
    const next = cloneMessage(pendingUser)
    // Edits and failed-turn retries replace the displayed turn and everything
    // after it; the replaced turn remains in the session as a sibling variant.
    const replacesMessageId = typeof next.metadata?.replacesMessageId === 'string'
      ? next.metadata.replacesMessageId
      : ''

    if (replacesMessageId) {
      const replacedIndex = messages.findIndex(message => message.id === replacesMessageId && message.role === 'user')
      if (replacedIndex >= 0) {
        if (!next.metadata.context) next.metadata.context = messages[replacedIndex].metadata?.context ?? null
        messages.splice(replacedIndex, messages.length - replacedIndex, next)
        return
      }
    }

    const existingIndex = messages.findIndex(message =>
      message.role === 'user'
      && message.content === next.content
      && message.id !== next.id
    )
    if (existingIndex >= 0) messages[existingIndex] = next
    else messages.push(next)
  }

  const setBranchMessages = (branchId: string, msgs: Message[]) => {
    branchCache.value.set(branchId, cloneMessages(msgs))
  }

  const ensureBranchMessages = (branchId: string) => {
    if (!branchCache.value.has(branchId)) branchCache.value.set(branchId, [])
    return branchCache.value.get(branchId)!
  }

  const appendToBranch = (branchId: string, msg: Message) => {
    const arr = ensureBranchMessages(branchId)
    arr.push(cloneMessage(msg))
    branchCache.value.set(branchId, [...arr])
  }

  const conversationScopeKey = (scope: string | null) => scope || GLOBAL_CONVERSATION_SCOPE
  const conversationPrefs = new Map<string, string>()
  const loadConversationPrefs = () => {
    try {
      const raw = localStorage.getItem(CONVERSATION_KEY)
      if (!raw) return
      for (const [scope, id] of Object.entries(JSON.parse(raw)) as [string, string][]) {
        if (scope && id) conversationPrefs.set(scope, id)
      }
    } catch {}
  }
  const saveConversationPrefs = () => {
    try {
      const values: Record<string, string> = {}
      for (const [scope, id] of conversationPrefs.entries()) values[scope] = id
      localStorage.setItem(CONVERSATION_KEY, JSON.stringify(values))
    } catch {}
  }
  loadConversationPrefs()

  const settingsWrites = new Map<string, Promise<void>>()
  let settingsRevision = 0
  let settingsLoad: Promise<void> = Promise.resolve()
  let settingsLoadError = ''
  const saveModelPrefs = () => {
    const id = currentConvId.value
    if (!id || !currentModel.value) return
    settingsRevision++
    const settings: ConversationModelSettings = { model: currentModel.value, reasoningEffort: reasoningEffort.value }
    const conversation = conversations.value.find(c => c.id === id)
    if (conversation) { conversation.model = settings.model; conversation.modelSettings = settings }
    const previous = settingsWrites.get(id) || Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      await api.updateConversationModelSettings(id, settings)
    })
    settingsWrites.set(id, write)
    void write.catch((error: Error) => {
      if (currentConvId.value === id && settingsWrites.get(id) === write) chatError.value = `保存模型设置失败：${error.message}`
    })
  }
  const setCurrentModel = (m: string) => {
    currentModel.value = m
    saveModelPrefs()
  }
  const setReasoningEffort = (e: string) => {
    reasoningEffort.value = e as ChatThinkingLevel
    saveModelPrefs()
  }
  const ensureModel = () => {
    if (!models.value.length) return
    if (!currentModel.value) setCurrentModel(models.value[0].id)
    else if (!models.value.some(m => m.id === currentModel.value)) {
      // Model ids are canonical `provider/modelId`; older conversations stored
      // the bare model id, which resolves to its first provider as before.
      const legacyMatch = models.value.find(m => m.model === currentModel.value)
        || models.value.find(m => m.id.endsWith('/' + currentModel.value))
      if (legacyMatch) setCurrentModel(legacyMatch.id)
    }
  }

  const syncStream = () => {
    const c = currentConvId.value, a = c ? activeStreams.has(c) : false
    isStreaming.value = a; streamingConvId.value = a ? c : null
    streamingMessageId.value = a && c ? (activeStreams.get(c) || '') : ''
    if (!a) streamingContent.value = ''
  }
  const refreshActiveInteraction = () => {
    const current = activeInteractionId.value ? interactions.value[activeInteractionId.value] : null
    if (current && current.kind !== 'notification' && !hiddenInteractionIds.value.has(current.requestId)
      && (!currentConvId.value || current.conversationId === currentConvId.value)
      && (!currentBranchId.value || current.branchId === currentBranchId.value)) return
    activeInteractionId.value = Object.values(interactions.value)
      .filter((item) => item.kind !== 'notification' && !hiddenInteractionIds.value.has(item.requestId)
        && (!currentConvId.value || item.conversationId === currentConvId.value)
        && (!currentBranchId.value || item.branchId === currentBranchId.value))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0]?.requestId || null
  }
  const dismissInteraction = (requestId: string) => {
    delete interactions.value[requestId]
    hiddenInteractionIds.value.delete(requestId)
    if (activeInteractionId.value === requestId) activeInteractionId.value = null
    refreshActiveInteraction()
  }
  const hideInteraction = (requestId: string) => {
    if (interactions.value[requestId]?.kind !== 'questionnaire') return
    hiddenInteractionIds.value.add(requestId)
    if (activeInteractionId.value === requestId) activeInteractionId.value = null
    refreshActiveInteraction()
  }
  const openInteraction = (requestId: string) => {
    const request = interactions.value[requestId]
    if (!request || request.kind !== 'questionnaire'
      || request.conversationId !== currentConvId.value
      || request.branchId !== currentBranchId.value) return
    hiddenInteractionIds.value.delete(requestId)
    activeInteractionId.value = requestId
  }
  const questionnaireForTool = (toolCallId: string) => Object.values(interactions.value).find((request) => {
    if (request.kind !== 'questionnaire' || request.conversationId !== currentConvId.value
      || request.branchId !== currentBranchId.value) return false
    const payload = request.payload as { toolCallId?: string } | null
    return payload?.toolCallId === toolCallId
  })
  const beginStreamConnection = (convId: string) => {
    const token = ++streamConnectionSeq
    streamConnectionTokens.set(convId, token)
    return token
  }
  const ownsStreamConnection = (convId: string, token: number) => streamConnectionTokens.get(convId) === token
  const invalidateStreamConnection = (convId: string) => { streamConnectionTokens.delete(convId) }
  const markActive = (c: string, m = '') => { activeStreams.set(c, m); syncStream() }
  const markInactive = (c: string, m?: string) => {
    const cur = activeStreams.get(c)
    if (m !== undefined && cur !== undefined && cur !== m) return
    activeStreams.delete(c)
    syncStream()
  }
  const acceptStreamEvent = (messageId: string, event: any) => {
    const sequence = Number(event?.eventSequence || 0)
    if (!sequence) return true
    const previous = streamEventSequences.get(messageId) || 0
    if (sequence <= previous) return false
    streamEventSequences.set(messageId, sequence)
    return true
  }
  const isCurrentRuntimeEvent = (event: any) => {
    const eventConversationId = event?.conversationId || event?.surface?.conversationId
    const eventBranchId = event?.branchId || event?.surface?.branchId
    if (eventConversationId && currentConvId.value && eventConversationId !== currentConvId.value) return false
    if (eventBranchId && currentBranchId.value && eventBranchId !== currentBranchId.value) return false
    return true
  }
  const detachConversationStream = (convId: string) => {
    const messageId = activeStreams.get(convId)
    const hadClientStream = activeStreams.has(convId)
      || abortControllers.has(convId)
      || streamConnectionTokens.has(convId)
    if (hadClientStream) {
      // This only closes the browser subscription. The API producer is
      // server-owned and keeps writing to streamBuffer for later replay.
      detachedStreams.add(convId)
      if (messageId) {
        cancelTextQueue(textQueues.get(messageId))
        textQueues.delete(messageId)
        // Replaying from zero after a route switch avoids losing events that
        // were accepted by the old socket but still sitting in its UI queue.
        streamEventSequences.delete(messageId)
      }
    }
    // Invalidate before aborting. Abort callbacks from the old socket must not
    // be able to clear a replacement subscription created immediately after
    // this route switch.
    invalidateStreamConnection(convId)
    abortControllers.get(convId)?.abort()
    abortControllers.delete(convId)
    if (activeStreams.has(convId)) markInactive(convId, messageId)
    const reconnectTimer = streamReconnectTimers.get(convId)
    if (reconnectTimer) window.clearTimeout(reconnectTimer)
    streamReconnectTimers.delete(convId)
  }
  const finalizeFailedStream = (convId: string, branchId: string | null | undefined, msg: Message | null) => {
    if (msg) {
      msg.metadata.pending = false
      msg.metadata.streamStatus = 'failed'
    }
    if (!branchId) return
    const arr = branchCache.value.get(branchId)
    if (!arr) return
    let changed = false
    for (const message of arr) {
      if (!message.metadata?.pending) continue
      message.metadata.pending = false
      if (message.id === msg?.id) message.metadata.streamStatus = 'failed'
      changed = true
    }
    if (changed) branchCache.value.set(branchId, [...arr])
    if (convId === currentConvId.value) streamingContent.value = ''
  }

  const applyPiUserEntry = (event: any, branchId?: string | null) => {
    if (event?.type !== 'pi_user_entry' || !event.messageId || !event.entryId) return
    const bid = branchId || currentBranchId.value
    if (!bid) return
    const arr = branchCache.value.get(bid)
    if (!arr) return
    const index = arr.findIndex(message => message.id === event.messageId)
    if (index < 0) return
    const mapped = cloneMessage(arr[index])
    mapped.id = event.entryId
    mapped.metadata = {
      ...mapped.metadata,
      pi: {
        ...(mapped.metadata.pi || {}),
        entryId: event.entryId,
        sessionFile: event.sessionFile,
      },
    }
    arr[index] = mapped
    branchCache.value.set(bid, [...arr])
  }

  const applyPiAssistantEntry = (event: any, branchId: string | null | undefined, fallback: Message): Message => {
    if (event?.type !== 'pi_assistant_entry' || !event.messageId || !event.entryId || !branchId) return fallback
    assistantEntryAliases.set(event.messageId, event.entryId)
    const arr = branchCache.value.get(branchId)
    if (!arr) return fallback
    const pendingIndex = arr.findIndex(message => message.id === event.messageId)
    if (pendingIndex < 0) return fallback

    const canonicalIndex = arr.findIndex(message => message.id === event.entryId)
    if (canonicalIndex >= 0 && canonicalIndex !== pendingIndex) {
      const canonical = arr[canonicalIndex]
      arr.splice(pendingIndex, 1)
      branchCache.value.set(branchId, [...arr])
      return fallback.id === event.messageId ? canonical : fallback
    }

    const mapped = cloneMessage(arr[pendingIndex])
    mapped.id = event.entryId
    mapped.metadata = {
      ...mapped.metadata,
      pending: false,
      streamStatus: 'completed',
      pi: {
        ...(mapped.metadata.pi || {}),
        entryId: event.entryId,
        sessionFile: event.sessionFile,
      },
    }
    arr[pendingIndex] = mapped
    branchCache.value.set(branchId, [...arr])
    return fallback.id === event.messageId ? mapped : fallback
  }

  const scheduleStreamReconnect = (convId: string, delayMs = 1200) => {
    const old = streamReconnectTimers.get(convId)
    if (old) window.clearTimeout(old)
    const timer = window.setTimeout(() => {
      streamReconnectTimers.delete(convId)
      if (currentConvId.value === convId) attachStream(convId).catch(() => {})
    }, delayMs)
    streamReconnectTimers.set(convId, timer)
  }

  // ── Empty conversation cleanup ───────────────────────────────────────

  /** Delete a conversation from the pending-empty set without triggering UI updates. */
  const deleteEmptyConv = async (id: string) => {
    pendingEmptyConvs.delete(id)
    try { await api.deleteConversation(id) } catch {}
  }

  /** Clean up all pending-empty conversations (called on beforeunload). */
  const cleanupEmptyConvs = () => {
    if (!pendingEmptyConvs.size) return
    for (const id of pendingEmptyConvs) {
      // Use fetch with keepalive for reliable delivery during page unload
      fetch(`/api/conversations/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
    }
    pendingEmptyConvs.clear()
  }

  // Register beforeunload handler once
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', cleanupEmptyConvs)
    // An archived or deleted project can no longer host conversations; fall
    // back to global chat instead of keeping a stale project scope.
    window.addEventListener('yarc-project-removed', ((e: CustomEvent) => {
      const projectId = e.detail?.projectId
      if (projectId && conversationScope.value === projectId) void setConversationScope(null)
    }) as EventListener)
    window.addEventListener('online', () => {
      if (currentConvId.value) scheduleStreamReconnect(currentConvId.value, 0)
    })

    window.addEventListener('yarc-pi-extension-run-start', ((e: CustomEvent) => {
      const detail = e.detail || {}
      if (detail.conversationId !== currentConvId.value || detail.branchId !== currentBranchId.value) return
      const currentMessageId = activeStreams.get(detail.conversationId)
      if (currentMessageId && currentMessageId !== detail.messageId) {
        abortControllers.get(detail.conversationId)?.abort()
        abortControllers.delete(detail.conversationId)
        markInactive(detail.conversationId, currentMessageId)
      }
      scheduleStreamReconnect(detail.conversationId, 0)
    }) as EventListener)

    window.addEventListener('yarc-pi-extension-run-complete', ((e: CustomEvent) => {
      const detail = e.detail || {}
      if (detail.conversationId !== currentConvId.value || detail.branchId !== currentBranchId.value) return
      if (activeStreams.get(detail.conversationId) === detail.messageId) {
        markInactive(detail.conversationId, detail.messageId)
      }
      void loadBranchMsgs(detail.conversationId, detail.branchId, true)
        .then(() => loadContextUsage(detail.conversationId, detail.branchId))
        .catch(() => {})
    }) as EventListener)

    window.addEventListener('yarc-pi-runtime-event', ((e: CustomEvent) => {
      const detail = e.detail || {}
      if (!detail.event || detail.conversationId !== currentConvId.value || detail.branchId !== currentBranchId.value) return
      const placeholder: Message = {
        id: 'runtime-sse',
        conversationId: detail.conversationId,
        branchId: detail.branchId,
        role: 'system',
        content: '',
        toolCalls: null,
        metadata: {},
        createdAt: new Date().toISOString(),
      }
      applyEvent(detail.event, placeholder, detail.conversationId)
    }) as EventListener)

    // Listen for /btw SSE events and forward to handleBtwEvent
    const btwEventTypes = ['btw_delta', 'btw_thinking', 'btw_done', 'btw_error', 'btw_cancelled', 'btw_start']
    for (const type of btwEventTypes) {
      window.addEventListener(`yarc-${type}`, ((e: CustomEvent) => {
        handleBtwEvent(e.detail)
      }) as EventListener)
    }

    // Listen for subagent status events
    const subagentEventTypes = ['subagent_started', 'subagent_status', 'subagent_complete', 'subagent_failed']
    for (const type of subagentEventTypes) {
      window.addEventListener(`yarc-${type}`, ((e: CustomEvent) => {
        handleSubagentEvent(e.detail)
      }) as EventListener)
    }
  }

  // ── API calls ──────────────────────────────────────────────────────

  const fetchConversations = async (projectId: string | null = conversationScope.value) => {
    const fetchSeq = ++conversationFetchSeq
    // Publish the requested scope before awaiting the network so late runtime
    // events cannot start a refresh for the scope we just left.
    conversationScope.value = projectId
    conversationListScope = projectId
    saveConversationScope(projectId)
    // On refresh we already know the last conversation/branch IDs. Start their
    // read-only requests alongside the list, but do not display anything until
    // the list confirms the conversation still belongs to this scope.
    const preferredId = conversationPrefs.get(conversationScopeKey(projectId))
    const preload = !currentConvId.value && preferredId ? preloadConversationHistory(preferredId) : undefined
    let res: { conversations: any[] }
    try {
      res = await api.getConversations(projectId)
    } catch (err) {
      if (fetchSeq === conversationFetchSeq) conversationListScope = undefined
      throw err
    }
    if (fetchSeq !== conversationFetchSeq) return

    const nextConversations = (res.conversations || []) as Conversation[]
    const previousConversationId = currentConvId.value
    const currentConversationStillVisible = !!previousConversationId
      && nextConversations.some(conversation => conversation.id === previousConversationId)

    // A route change can replace the conversation list while the old project
    // conversation is still selected. Clear it before rendering the new list;
    // otherwise the message pane and composer continue operating on the old
    // project's conversation even though the history menu has changed.
    if (previousConversationId && !currentConversationStillVisible) {
      detachConversationStream(previousConversationId)
      if (pendingEmptyConvs.has(previousConversationId)) {
        pendingEmptyConvs.delete(previousConversationId)
        void deleteEmptyConv(previousConversationId)
      }
      conversationSelectionSeq++
      variantSelectionSeq++
      currentConvId.value = null
      branchCache.value.clear()
      currentBranchId.value = null
      currentContextUsage.value = null
      clearRuntimeUi()
      syncStream()
    }

    conversations.value = nextConversations
    if (conversations.value.length && !currentConvId.value) {
      const preferred = preferredId && conversations.value.some(conversation => conversation.id === preferredId)
        ? preferredId
        : conversations.value[0].id
      await selectConversation(preferred, preload?.conversationId === preferred ? preload : undefined)
    } else if (!conversations.value.length) {
      conversationPrefs.delete(conversationScopeKey(projectId))
      saveConversationPrefs()
    }
  }

  /**
   * Switch the chat between global conversations (null) and one project's
   * conversations. Page navigation never calls this implicitly except when the
   * user enters a project workspace; see PapersPage's route watcher.
   */
  const setConversationScope = async (projectId: string | null) => {
    if (conversationListScope === projectId && conversationScope.value === projectId) return
    try {
      await fetchConversations(projectId)
    } catch (err) {
      chatError.value = (err as Error).message || '加载对话列表失败'
    }
  }

  const fetchModels = async () => {
    modelsError.value = ''
    try { const r = await api.getModels(); models.value = r.models || []; ensureModel() }
    catch (e) { models.value = []; modelsError.value = (e as Error).message }
  }

  // No reactive writes here: speculative responses may belong to a removed
  // conversation, a deleted branch, or a workspace the user has already left.
  const fetchConversationHistory = async (convId: string): Promise<ConversationHistory> => {
    const result = await api.getConversationMessages(convId)
    return {
      messages: (result.messages || []).map(message => convertPiMessage(message, convId, SESSION_VIEW_ID)),
      thinkingLevel: result.thinkingLevel ?? null,
    }
  }

  const preloadConversationHistory = (convId: string): ConversationHistoryPreload => ({
    conversationId: convId,
    history: currentConvId.value === convId && branchCache.value.has(SESSION_VIEW_ID)
      ? Promise.resolve(null)
      : fetchConversationHistory(convId).catch(() => null),
  })

  /** Load the conversation's active path (cache-first unless forced). */
  const loadBranchMsgs = async (convId: string, branchId: string = SESSION_VIEW_ID, force = false): Promise<Message[]> => {
    if (currentConvId.value === convId && !force && branchCache.value.has(branchId)) {
      return branchCache.value.get(branchId)!
    }
    try {
      const msgs = (await fetchConversationHistory(convId)).messages
      // branchCache is scoped to the selected conversation. Ignore late loads
      // from a stream or selection that belongs to a conversation left behind.
      if (currentConvId.value === convId) setBranchMessages(branchId, msgs)
      return msgs
    } catch { return [] }
  }

  const loadContextUsage = async (convId: string, branchId: string) => {
    try {
      const r = await api.getConversationContextUsage(convId)
      if (currentConvId.value === convId && currentBranchId.value === branchId) currentContextUsage.value = r.contextUsage
    } catch {
      if (currentConvId.value === convId && currentBranchId.value === branchId) currentContextUsage.value = null
    }
  }

  const clearRuntimeUi = () => {
    uiStatus.value = {}
    uiWidgets.value = {}
    uiFooterText.value = ''
    uiFooterSurfaceId.value = ''
    uiHeaderLines.value = []
    uiHeaderSurfaceId.value = ''
    uiTitle.value = ''
    uiWorking.value = {}
    runtimeCommands.value = []
    runtimeState.value = ''
    tuiSurfaces.value = {}
  }

  const loadRuntimeSnapshot = async (convId: string, branchId: string) => {
    try {
      const response = await api.getPiRuntime(convId, branchId)
      if (currentConvId.value !== convId || currentBranchId.value !== branchId) return
      const snapshot = response.runtime
      clearRuntimeUi()
      runtimeCommands.value = snapshot?.commands || []
      runtimeState.value = snapshot?.state || ''
      tuiSurfaces.value = Object.fromEntries((snapshot?.surfaces || []).map((surface: PiTuiSurfaceState) => [surface.surfaceId, surface]))
      const placeholder: Message = { id: 'runtime-ui', conversationId: convId, branchId, role: 'system', content: '', toolCalls: null, metadata: {}, createdAt: new Date().toISOString() }
      for (const surface of snapshot?.surfaces || []) applyEvent({ type: 'agent_ui_tui_open', surface }, placeholder, convId)
      for (const event of snapshot?.uiEvents || []) applyEvent(event, placeholder, convId)
    } catch {
      if (currentConvId.value === convId && currentBranchId.value === branchId) runtimeState.value = 'failed'
    }
  }

  const syncComposer = async (text: string, selectionStart: number, selectionEnd: number) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return
    composerRevision += 1
    await api.updatePiComposer(convId, {
      branchId,
      text,
      selectionStart,
      selectionEnd,
      revision: composerRevision,
      clientId: runtimeClientId,
    }).catch(() => {})
  }

  const getRuntimeAutocomplete = async (text: string, cursor: number, force = false) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return null
    const before = text.slice(0, cursor)
    const lines = text.split('\n')
    const cursorLine = before.split('\n').length - 1
    const cursorCol = before.length - (before.lastIndexOf('\n') + 1)
    const response = await api.getPiAutocomplete(convId, { branchId, lines, cursorLine, cursorCol, force }).catch(() => null)
    return response?.result || null
  }

  const applyRuntimeAutocomplete = async (text: string, cursor: number, item: { value: string; label: string; description?: string }, prefix: string) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return null
    const before = text.slice(0, cursor)
    const lines = text.split('\n')
    const cursorLine = before.split('\n').length - 1
    const cursorCol = before.length - (before.lastIndexOf('\n') + 1)
    const response = await api.applyPiAutocomplete(convId, { branchId, lines, cursorLine, cursorCol, item, prefix }).catch(() => null)
    return response?.result || null
  }

  const sendTuiInput = async (surfaceId: string, data: string) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return
    await api.sendPiTuiInput(convId, surfaceId, { branchId, data, revision: tuiSurfaces.value[surfaceId]?.revision, clientId: runtimeClientId }).catch(() => {})
  }

  const resizeTui = async (surfaceId: string, cols: number, rows: number) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return
    await api.resizePiTui(convId, surfaceId, { branchId, cols, rows, revision: tuiSurfaces.value[surfaceId]?.revision, clientId: runtimeClientId }).catch(() => {})
  }

  const closeTui = async (surfaceId: string) => {
    const convId = currentConvId.value
    const branchId = currentBranchId.value
    if (!convId || !branchId) return
    await api.closePiTui(convId, surfaceId, { branchId, clientId: runtimeClientId }).catch(() => {})
  }

  const selectConversation = async (id: string, preloaded?: ConversationHistoryPreload) => {
    if (!id) return
    conversationPrefs.set(conversationScopeKey(conversationScope.value), id)
    saveConversationPrefs()
    const selection = ++conversationSelectionSeq
    variantSelectionSeq++
    const previousConversationId = currentConvId.value

    // A chat producer is server-owned and continues after its WebSocket is
    // closed. Detach the old conversation locally; selecting it again will
    // replay its buffer and subscribe to the still-running producer.
    if (previousConversationId && previousConversationId !== id) {
      detachConversationStream(previousConversationId)
    }

    // If switching away from an empty conversation, delete it
    if (previousConversationId && previousConversationId !== id && pendingEmptyConvs.has(previousConversationId)) {
      conversations.value = conversations.value.filter(c => c.id !== previousConversationId)
      deleteEmptyConv(previousConversationId)
    }

    // Clear conversation-scoped view state immediately: the cache key is the
    // constant session view id, unique only within a single conversation.
    if (previousConversationId !== id) {
      branchCache.value.clear()
      currentBranchId.value = null
      currentContextUsage.value = null
      clearRuntimeUi()
      historyLoading.value = true
    }

    try {
      currentConvId.value = id
      chatError.value = ''
      const conversation = conversations.value.find(c => c.id === id)
      if (previousConversationId !== id) {
        currentModel.value = conversation?.modelSettings?.model || conversation?.model || ''
        reasoningEffort.value = conversation?.modelSettings?.reasoningEffort || 'off'
      }
      const revision = settingsRevision
      settingsLoadError = ''
      settingsLoad = (async () => {
        try {
          await settingsWrites.get(id)
          const result = await api.getConversationModelSettings(id)
          if (selection !== conversationSelectionSeq || currentConvId.value !== id || revision !== settingsRevision) return
          currentModel.value = result.modelSettings?.model || result.model || ''
          reasoningEffort.value = result.modelSettings?.reasoningEffort || 'off'
          if (conversation) { conversation.model = result.model; conversation.modelSettings = result.modelSettings }
        } catch (error) {
          if (selection === conversationSelectionSeq && currentConvId.value === id) {
            settingsLoadError = `加载模型设置失败：${(error as Error).message}`
            chatError.value = settingsLoadError
          }
        }
      })()
      // Model settings and history are independent. Keep send() waiting on
      // settingsLoad, but do not hide messages behind a slow settings request.
      const settingsForSelection = settingsLoad
      const preload = preloaded?.conversationId === id ? preloaded : preloadConversationHistory(id)
      const target = SESSION_VIEW_ID
      currentBranchId.value = target
      let history = await preload.history
      if (selection !== conversationSelectionSeq || currentConvId.value !== id) return
      if (history) setBranchMessages(target, history.messages)
      else if (!branchCache.value.has(target)) {
        // No preload (or it failed): fetch once more. Reselecting the active
        // conversation keeps its cache, which may hold a live stream.
        try { history = await fetchConversationHistory(id) } catch (err) {
          history = null
          if (selection === conversationSelectionSeq && currentConvId.value === id) chatError.value = `加载对话历史失败：${(err as Error).message}`
        }
        if (selection !== conversationSelectionSeq || currentConvId.value !== id) return
        setBranchMessages(target, history?.messages || [])
      }
      historyLoading.value = false
      // History is already rendered. Both requests may wait for the same Pi
      // Runtime to start, so issue them together instead of back to back.
      // The runtime snapshot still finishes before attachStream because it
      // resets runtime UI state that the stream replay then fills in.
      await Promise.all([settingsForSelection, loadContextUsage(id, target), loadRuntimeSnapshot(id, target)])
      if (selection !== conversationSelectionSeq || currentConvId.value !== id) return
      if (!conversation?.modelSettings && revision === settingsRevision) {
        const level = history?.thinkingLevel
        if (level && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level)) {
          reasoningEffort.value = level as ChatThinkingLevel
        }
      }

      syncStream()
      refreshActiveInteraction()
      await attachStream(id)

      // Detect subagent runs in loaded messages for real-time tracking
      if (selection === conversationSelectionSeq && currentConvId.value === id) detectSubagentRuns().catch(() => {})
    } finally {
      if (selection === conversationSelectionSeq) historyLoading.value = false
    }
  }

  /**
   * Show another version of a user turn. The server records the selection and
   * returns the new active path (continuing from that version's newest reply).
   */
  const selectVariant = async (entryId: string) => {
    const convId = currentConvId.value
    if (!convId || !entryId || isStreaming.value) return
    const selection = ++variantSelectionSeq
    try {
      const result = await api.selectConversationEntry(convId, entryId)
      if (selection !== variantSelectionSeq || currentConvId.value !== convId) return
      setBranchMessages(SESSION_VIEW_ID, (result.messages || []).map(message => convertPiMessage(message, convId, SESSION_VIEW_ID)))
      chatError.value = ''
    } catch (err) {
      if (selection === variantSelectionSeq && currentConvId.value === convId) chatError.value = (err as Error).message || '切换版本失败'
      return
    }
    await loadContextUsage(convId, SESSION_VIEW_ID)
    detectSubagentRuns().catch(() => {})
  }

  // New conversations belong to the selected chat scope unless a caller asks
  // for a specific workspace explicitly.
  const createConversation = async (paperId?: string, projectId: string | null = conversationScope.value) => {
    // If current conversation is empty, delete it first
    if (currentConvId.value && pendingEmptyConvs.has(currentConvId.value)) {
      const emptyId = currentConvId.value
      currentConvId.value = null
      conversations.value = conversations.value.filter(c => c.id !== emptyId)
      deleteEmptyConv(emptyId)
    }

    ensureModel()
    const modelSettings = currentModel.value ? { model: currentModel.value, reasoningEffort: reasoningEffort.value } : undefined
    const r = await api.createConversation({ paperId, projectId: projectId || undefined, model: currentModel.value || undefined, modelSettings })
    r.conversation.modelSettings = modelSettings || null
    conversationScope.value = projectId || null
    saveConversationScope(conversationScope.value)
    const previousConversationId = currentConvId.value
    if (previousConversationId && previousConversationId !== r.conversation.id) {
      detachConversationStream(previousConversationId)
    }
    conversationSelectionSeq++
    variantSelectionSeq++
    conversations.value.unshift(r.conversation)
    currentConvId.value = r.conversation.id
    settingsLoadError = ''
    settingsLoad = Promise.resolve()
    conversationPrefs.set(conversationScopeKey(conversationScope.value), r.conversation.id)
    saveConversationPrefs()
    chatError.value = ''
    pendingEmptyConvs.add(r.conversation.id)
    branchCache.value.clear()
    currentBranchId.value = SESSION_VIEW_ID
    branchCache.value.set(SESSION_VIEW_ID, [])
    currentContextUsage.value = null
    syncStream()
    return r.conversation
  }

  const renameConversation = async (id: string, title: string) => {
    const t = title.trim(); if (!t) return
    await api.updateConversationTitle(id, t)
    const c = conversations.value.find(x => x.id === id); if (c) { c.title = t; c.updatedAt = new Date().toISOString() }
  }

  const respondInteraction = async (requestId: string, response: AgentInteractionResponse) => {
    // E6: Include conversationId for server-side validation
    const interaction = interactions.value[requestId]
    await api.respondAgentInteraction(requestId, {
      ...response,
      conversationId: interaction?.conversationId,
      branchId: interaction?.branchId,
      clientId: runtimeClientId,
    })
    dismissInteraction(requestId)
  }

  const askBtw = async (question: string) => {
    const q = question.trim()
    if (!q) return
    if (!currentConvId.value) throw new Error('请先选择一个对话后再使用 /btw')

    const item: BtwItem = {
      id: createClientId(),
      conversationId: currentConvId.value,
      branchId: currentBranchId.value,
      question: q,
      answer: '',
      loading: true,
      createdAt: new Date().toISOString(),
    }
    btwItems.value.unshift(item)
    btwPanelOpen.value = true

    try {
      // Start streaming btw run
      const response = await api.startBtw(currentConvId.value, {
        question: q,
        branchId: currentBranchId.value || undefined,
        model: currentModel.value || undefined,
        reasoningEffort: reasoningEffort.value === 'off' ? undefined : reasoningEffort.value as ThinkingLevel,
        thinkingEnabled: reasoningEffort.value !== 'off',
      })
      item.runId = response.runId
    } catch (err) {
      item.error = (err as Error).message || '侧问失败'
      item.loading = false
      btwItems.value = [...btwItems.value]
    }
  }

  /** Handle btw SSE events from the global event stream. */
  const handleBtwEvent = (event: any) => {
    if (!event?.type?.startsWith('btw_')) return
    const runId = event.runId
    if (!runId) return

    const item = btwItems.value.find(i => i.runId === runId)
    if (!item) return

    switch (event.type) {
      case 'btw_delta':
        item.answer += event.content || ''
        btwItems.value = [...btwItems.value]
        break
      case 'btw_thinking':
        item.thinking = (item.thinking || '') + (event.content || '')
        break
      case 'btw_done':
        item.answer = event.answer || item.answer || 'Pi 没有返回内容。'
        item.loading = false
        btwItems.value = [...btwItems.value]
        break
      case 'btw_error':
        item.error = event.error || '侧问失败'
        item.loading = false
        btwItems.value = [...btwItems.value]
        break
      case 'btw_cancelled':
        item.cancelled = true
        item.loading = false
        if (!item.answer) item.answer = '已取消'
        btwItems.value = [...btwItems.value]
        break
    }
  }

  /** Handle subagent SSE events from the global event stream. */
  const handleSubagentEvent = (event: any) => {
    if (!event?.runId) return
    const runId = event.runId

    // Only track events for the current conversation
    if (event.conversationId && event.conversationId !== currentConvId.value) return

    switch (event.type) {
      case 'subagent_started':
        if (!activeSubagentRuns.value[runId]) {
          activeSubagentRuns.value[runId] = {
            runId,
            messageId: event.messageId || '',
            status: 'running',
          }
        }
        break
      case 'subagent_status': {
        const run = activeSubagentRuns.value[runId]
        if (run) {
          run.currentState = event.state
          run.currentTool = event.currentTool
          activeSubagentRuns.value = { ...activeSubagentRuns.value }
        }
        break
      }
      case 'subagent_complete': {
        const run = activeSubagentRuns.value[runId]
        if (run) {
          run.status = 'completed'
          run.summary = event.summary
          run.result = event.result
          activeSubagentRuns.value = { ...activeSubagentRuns.value }
          setTimeout(() => { delete activeSubagentRuns.value[runId] }, 60_000)
        }
        // Send result to conversation with persisted file path
        if (event.conversationId && event.conversationId === currentConvId.value && !isStreaming.value) {
          const agentName = event.agent || 'subagent'
          const resultFile = event.resultFile || ''
          sendMessage(`[子任务完成] ${agentName}（${runId}）已完成。结果文件：${resultFile}。请用 read 查看详情并继续回答。`)
        }
        break
      }
      case 'subagent_failed': {
        const run = activeSubagentRuns.value[runId]
        if (run) {
          run.status = 'failed'
          run.error = event.error
          activeSubagentRuns.value = { ...activeSubagentRuns.value }
          setTimeout(() => { delete activeSubagentRuns.value[runId] }, 60_000)
        }
        break
      }
    }
  }

  const cancelBtw = async (runId: string) => {
    if (!currentConvId.value) return
    try {
      await api.cancelBtw(currentConvId.value, runId)
    } catch {}
    const item = btwItems.value.find(i => i.runId === runId)
    if (item) {
      item.cancelled = true
      item.loading = false
      btwItems.value = [...btwItems.value]
    }
  }

  const insertBtwAnswer = (runId: string) => {
    const item = btwItems.value.find(i => i.runId === runId)
    if (item?.answer) pendingPrompt.value = item.answer
  }

  const sendBtwAsMainMessage = async (runId: string) => {
    const item = btwItems.value.find(i => i.runId === runId)
    if (!item?.answer) return
    await sendMessage(item.answer)
  }

  const clearBtwItems = () => { btwItems.value = [] }

  const deleteConversation = async (id: string) => {
    await api.deleteConversation(id)
    pendingEmptyConvs.delete(id)
    if (conversationPrefs.get(conversationScopeKey(conversationScope.value)) === id) {
      conversationPrefs.delete(conversationScopeKey(conversationScope.value))
      saveConversationPrefs()
    }
    conversations.value = conversations.value.filter(c => c.id !== id)
    for (const [requestId, interaction] of Object.entries(interactions.value)) {
      if (interaction.conversationId === id) dismissInteraction(requestId)
    }
    refreshActiveInteraction()
    branchCache.value.clear()
    if (currentConvId.value === id) {
      const nextId = conversations.value[0]?.id
      currentConvId.value = null
      if (nextId) await selectConversation(nextId)
      else currentBranchId.value = null
    }
  }

  // ── Send message ──────────────────────────────────────────────────

  const checkingReferences = ref(false)
  let referenceCheck: ReferenceCheck | undefined
  const registerReferenceCheck = (check: ReferenceCheck) => {
    referenceCheck = check
    return () => { if (referenceCheck === check) referenceCheck = undefined }
  }

  const sendMessage = async (content: string, opts: { editMessageId?: string; retryMessageId?: string; acceptDraft?: () => boolean } = {}) => {
    chatError.value = ''
    const pdfAtSend = pdfContext.value
    const pdf = pdfAtSend ? { ...pdfAtSend } : null
    let currentResource: CurrentChatResource | undefined
    // Retries replay the original canonical prompt; /compact doesn't inject file context.
    const refs = !opts.retryMessageId && !/^\s*\/compact(?:\s|$)/i.test(content) ? parseChatFileReferences(content) : null
    if (refs && (refs.current || refs.paths.length)) {
      if (checkingReferences.value) return
      const check = referenceCheck
      const projectId = conversationWorkspaceProjectId.value
      const conversation = currentConvId.value
      const scope = conversationScope.value
      const branch = currentBranchId.value
      const stillCurrent = () => check === referenceCheck && conversation === currentConvId.value && scope === conversationScope.value
        && projectId === conversationWorkspaceProjectId.value && branch === currentBranchId.value && !isStreaming.value
      if (!check || projectId !== scope) { chatError.value = '对话尚未就绪，请稍后重新发送'; return }
      checkingReferences.value = true
      try {
        const result = await check(refs, projectId, stillCurrent)
        if (!result || !stillCurrent()) return
        currentResource = result.currentResource
      } catch (error) {
        if (stillCurrent()) chatError.value = (error as Error).message || '无法核对文件引用，请重试'
        return
      } finally {
        checkingReferences.value = false
      }
    }
    if (opts.acceptDraft && !opts.acceptDraft()) return
    let assistantMsg: Message | null = null
    let convId = ''
    let streamConnectionToken: number | null = null
    let shouldReconnect = false
    const requestContext = !opts.retryMessageId && (pdf || currentResource)
      ? {
          ...(pdf || { pageNumber: 0, selectedText: '' }),
          ...(currentResource ? { currentResource } : {}),
        }
      : null

    try {
      const conversationPaperId = requestContext?.paperId
        || (requestContext?.currentResource?.type === 'paper' ? requestContext.currentResource.paperId : undefined)
      if (!currentConvId.value) await createConversation(conversationPaperId)
      convId = currentConvId.value || ''
      await settingsLoad
      if (currentConvId.value !== convId) throw new Error('对话已切换，请重新发送')
      if (settingsLoadError) throw new Error(settingsLoadError)
      if (!currentBranchId.value) throw new Error('会话正在加载，请稍后重试')
      ensureModel()
      if (!convId) throw new Error('没有可用对话')
      if (currentModel.value && models.value.length && !models.value.some(m => m.id === currentModel.value)) {
        throw new Error(`会话模型 ${currentModel.value} 不可用，请重新选择模型`)
      }
      await settingsWrites.get(convId)
      if (currentConvId.value !== convId) throw new Error('对话已切换，请重新发送')

      // Conversation will have content, remove from empty tracking
      pendingEmptyConvs.delete(convId)

      if (!opts.editMessageId && !opts.retryMessageId) {
        // Optimistic: add user message to cache
        const um: Message = { id: createClientId(), conversationId: convId, branchId: currentBranchId.value, role: 'user', content, toolCalls: null, metadata: { pending: true, context: requestContext }, createdAt: new Date().toISOString() }
        if (currentBranchId.value) appendToBranch(currentBranchId.value, um)
      }

      streamConnectionToken = beginStreamConnection(convId)
      markActive(convId)
      streamingContent.value = ''

      const thinkingEnabled = reasoningEffort.value !== 'off'
      assistantMsg = await streamWs(convId, {
        type: 'chat', content, model: currentModel.value || undefined,
        thinking_enabled: thinkingEnabled,
        ...(thinkingEnabled ? { reasoning_effort: reasoningEffort.value as ThinkingLevel } : {}),
        context: requestContext || undefined,
        ...(opts.editMessageId ? { editMessageId: opts.editMessageId } : {}),
        ...(opts.retryMessageId ? { retryMessageId: opts.retryMessageId } : {}),
      }, streamConnectionToken)
    } catch (e) {
      const err = e as Error
      shouldReconnect = err.name !== 'AbortError'
      if (currentConvId.value === convId) {
        chatError.value = err.name === 'AbortError' ? '已停止' : (err.message || '发送失败')
      }
    } finally {
      if (convId) {
        // A route switch invalidates this token. In that case the old
        // sendMessage promise is only settling its detached socket and must
        // not clear or reconnect a newer subscription for the same conversation.
        if (streamConnectionToken !== null && ownsStreamConnection(convId, streamConnectionToken)) {
          invalidateStreamConnection(convId)
          markInactive(convId, assistantMsg?.id)
          if (shouldReconnect) scheduleStreamReconnect(convId)
        }
      } else syncStream()
      // A detached background send may settle after the user has moved to a
      // different conversation/resource; do not clear that new view's context.
      if ((!convId || currentConvId.value === convId) && pdfContext.value === pdfAtSend) pdfContext.value = null
    }
  }

  // ── WebSocket streaming ──────────────────────────────────────────

  const streamWs = async (convId: string, payload: any, connectionToken: number | null): Promise<Message | null> => {
    if (connectionToken === null || !ownsStreamConnection(convId, connectionToken)) {
      throw new DOMException('Detached', 'AbortError')
    }
    abortControllers.get(convId)?.abort()
    const abort = new AbortController()
    abortControllers.set(convId, abort)

    return new Promise((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${location.host}/api/chat?conversation_id=${convId}`)
      let msg: Message | null = null
      let streamFailed = false
      let hasAnswerText = false
      let terminalReceived = false
      let settled = false

      const clearAbortController = () => {
        if (abortControllers.get(convId) === abort) abortControllers.delete(convId)
      }
      const resolveOnce = (value: Message | null) => {
        if (settled) return
        settled = true
        clearAbortController()
        resolve(value)
      }
      const rejectOnce = (error: Error) => {
        if (settled) return
        settled = true
        clearAbortController()
        reject(error)
      }

      abort.signal.addEventListener('abort', () => {
        if (settled) return
        rejectOnce(new DOMException('Aborted', 'AbortError'))
        ws.close()
      })
      ws.onopen = () => {
        if (abort.signal.aborted || currentConvId.value !== convId || connectionToken === null || !ownsStreamConnection(convId, connectionToken)) {
          rejectOnce(new DOMException('Detached', 'AbortError'))
          ws.close()
          return
        }
        ws.send(JSON.stringify(payload))
      }

      ws.onmessage = async (ev) => {
        if (settled || terminalReceived) return
        try {
          const d = JSON.parse(ev.data)
          // The server keeps producing after a conversation switch, but this
          // detached socket must never mutate the newly selected conversation.
          if (currentConvId.value !== convId || connectionToken === null || !ownsStreamConnection(convId, connectionToken)) {
            rejectOnce(new DOMException('Detached', 'AbortError'))
            ws.close()
            return
          }

          if (d.type !== 'stream_start' && !isCurrentRuntimeEvent(d)) return

          if (d.type === 'stream_start') {
            if (typeof d.conversationTitle === 'string' && d.conversationTitle) {
              const conv = conversations.value.find(c => c.id === convId)
              if (conv?.title === '新对话') {
                conv.title = d.conversationTitle
                conv.updatedAt = new Date().toISOString()
              }
            }

            // Ensure the session view's cache exists
            const bid = currentBranchId.value || SESSION_VIEW_ID
            ensureBranchMessages(bid)

            // Add/update the user message. Edits and retries replace the
            // displayed turn and everything after it (see replacesMessageId).
            if (d.userMessage) {
              const arr = branchCache.value.get(bid)!
              reconcilePendingUserMessage(arr, d.userMessage)
              branchCache.value.set(bid, [...arr])
            }

            // Create assistant placeholder and get the cached reference
            // (appendToBranch clones, so we must use the cached copy for live mutations).
            const created: Message = { id: d.messageId, conversationId: convId, branchId: bid, role: 'assistant', content: '', toolCalls: null, metadata: { pending: true, segments: [], streamStatus: 'streaming' }, createdAt: new Date().toISOString() }
            appendToBranch(bid, created)
            msg = branchCache.value.get(bid)!.slice(-1)[0]!
            if (!streamEventSequences.has(created.id)) streamEventSequences.set(created.id, 0)
            markActive(convId, created.id)
            return
          }

          if (msg && !acceptStreamEvent(msg.id, d)) return

          if (d.type === 'done') {
            terminalReceived = true
            if (msg && hasAnswerText && !streamFailed) notifyInBackground('answer', msg.id)
            if (msg) flushTextQueue(msg, convId)
            const bid = msg?.branchId || currentBranchId.value
            flushBranchTextQueues(bid, convId)
            if (streamFailed) {
              // The server sends `done` only after Pi has finished persisting
              // the session. Reload after failures as well as successes so
              // temporary pending IDs are replaced by canonical Pi entry IDs
              // (and variants) before the user can edit this turn again.
              finalizeFailedStream(convId, bid, msg)
            }

            try {
              if (bid) {
                await loadBranchMsgs(convId, bid, true)
                await loadContextUsage(convId, bid)
              }
            } catch {
              // Terminal stream settlement must not depend on a follow-up
              // reconciliation request. The next normal branch load retries it.
            } finally {
              detectSubagentRuns().catch(() => {})
              if (msg) streamEventSequences.delete(msg.id)
              resolveOnce(msg)
              ws.close()
            }
            return
          }

          if (d.type === 'pi_user_entry') {
            applyPiUserEntry(d, msg?.branchId || currentBranchId.value)
            return
          }

          if (d.type === 'error') {
            streamFailed = true
            if (msg) applyEvent(d, msg, convId)
            else if (convId === currentConvId.value) chatError.value = d.message || '发送失败'
            return
          }

          if (msg) {
            if (d.type === 'text' && d.content) hasAnswerText = true
            applyEvent(d, msg, convId)
          }

          // Ignore Pi entry mapping events here. The branch reload on `done`
          // replaces all pending in-flight messages with canonical Pi JSONL
          // entries, so temporary IDs never enter edit/fork logic.
        } catch {}
      }

      ws.onerror = () => {
        if (settled || terminalReceived || abort.signal.aborted) return
        rejectOnce(new Error('WebSocket 连接失败'))
      }
      ws.onclose = (e) => {
        if (settled || terminalReceived) return
        if (abort.signal.aborted) rejectOnce(new DOMException('Aborted', 'AbortError'))
        else rejectOnce(new Error(e.wasClean ? '流式连接已关闭' : '连接断开'))
      }
    })
  }

  // ── Event handling ────────────────────────────────────────────────

  const ensureSeg = (m: Message): ChatSegment[] => {
    if (!Array.isArray(m.metadata.segments)) m.metadata.segments = []
    return m.metadata.segments as ChatSegment[]
  }
  const appendSeg = (m: Message, t: string, type: 'text' | 'thinking' | 'error' = 'text') => {
    const segments = ensureSeg(m)
    const last = segments[segments.length - 1]
    if (last?.type === type) {
      last.text = (last.text || '') + t
      return
    }

    if (type === 'thinking') {
      // Multiple provider reasoning blocks can occur before the next tool call.
      // Keep them in one card for that phase, even if text blocks sit between.
      for (let index = segments.length - 1; index >= 0; index--) {
        const segment = segments[index]
        if (segment.type === 'tool') break
        if (segment.type === 'thinking') {
          segment.text = `${segment.text || ''}\n\n${t}`
          return
        }
      }
    }

    segments.push({ type, text: t })
  }
  const pushTool = (m: Message, id: string) => {
    const segments = ensureSeg(m)
    if (!segments.some(segment => segment.type === 'tool' && segment.toolCallId === id)) {
      segments.push({ type: 'tool', toolCallId: id })
    }
  }

  const appendText = (m: Message, t: string, c: string) => {
    if (c === currentConvId.value) streamingContent.value += t
    m.content += t
    appendSeg(m, t)
  }

  const flushTextQueue = (m: Message, c: string) => {
    const queued = textQueues.get(m.id)
    if (!queued) return
    cancelTextQueue(queued)
    textQueues.delete(m.id)
    if (queued.buf) appendText(m, queued.buf, c)
  }

  const flushBranchTextQueues = (branchId: string | null | undefined, conversationId: string) => {
    if (!branchId) return
    for (const message of branchCache.value.get(branchId) || []) flushTextQueue(message, conversationId)
  }

  // Reveal buffered text once per display frame, in even shares that finish
  // within STREAM_DRAIN_MS of the latest chunk. The old fixed 6 chars per
  // 16 ms timer drifted against the display refresh (uneven steps) and fell
  // behind fast models, then dumped the backlog at once.
  const scheduleTextReveal = (id: string, m: Message, c: string, q: TextQueue) => {
    if (q.timer !== null || q.frame !== null) return
    const step = () => {
      q.timer = null
      q.frame = null
      if (textQueues.get(id) !== q) return
      const now = performance.now()
      const count = safeRevealEnd(q.buf, streamRevealCount(q.buf.length, now - q.last, q.deadline - q.last))
      q.last = now
      const chunk = q.buf.slice(0, count)
      q.buf = q.buf.slice(count)
      if (chunk) appendText(m, chunk, c)
      if (q.buf) scheduleTextReveal(id, m, c, q)
      else textQueues.delete(id)
    }
    // Background tabs get no animation frames; keep the text moving anyway.
    if (document.hidden) q.timer = window.setTimeout(step, 100)
    else q.frame = window.requestAnimationFrame(step)
  }

  const enqueue = (m: Message, t: string, c: string) => {
    const id = m.id
    const now = performance.now()
    let q = textQueues.get(id)
    if (!q) {
      q = { buf: '', timer: null, frame: null, deadline: now, last: now }
      textQueues.set(id, q)
    }
    if (!q.buf) q.last = now
    q.buf += t
    q.deadline = now + STREAM_DRAIN_MS
    scheduleTextReveal(id, m, c, q)
  }

  // Streamed events arrive in long runs for one assistant message (a token or
  // a tool-argument chunk each). Scanning the conversation for every event made
  // replaying a long run quadratic, so remember where the last one was found.
  // The position is only a hint: it is checked against the message id on every
  // use, which stays correct when messages are replaced, removed or reloaded.
  let eventAssistantIndex = -1
  const resolveEventAssistant = (d: any, fallback: Message, convId: string): Message => {
    const rawMessageId = typeof d.assistantMessageId === 'string'
      ? d.assistantMessageId
      : d.type === 'assistant_message_start' && typeof d.messageId === 'string'
        ? d.messageId
        : fallback.id
    const messageId = assistantEntryAliases.get(rawMessageId) || rawMessageId
    if (!messageId || messageId === fallback.id) return fallback

    const branchId = d.branchId || fallback.branchId || currentBranchId.value || ''
    const branch = ensureBranchMessages(branchId)
    const hinted = branch[eventAssistantIndex]
    if (hinted?.id === messageId) return hinted
    const index = branch.findIndex(message => message.id === messageId)
    eventAssistantIndex = index >= 0 ? index : branch.length
    let target = index >= 0 ? branch[index] : undefined
    if (!target) {
      target = {
        id: messageId,
        conversationId: convId,
        branchId,
        role: 'assistant',
        content: '',
        toolCalls: null,
        metadata: { pending: true, segments: [], streamStatus: 'streaming', runGroupId: d.runGroupId },
        createdAt: new Date().toISOString(),
      }
      branch.push(target)
      branchCache.value.set(branchId, [...branch])
    }
    return target
  }

  const applyEvent = (d: any, fallbackMessage: Message, c: string, options: { immediateText?: boolean; replay?: boolean } = {}) => {
    if (!isCurrentRuntimeEvent(d)) return
    const m = resolveEventAssistant(d, fallbackMessage, c)
    switch (d.type) {
      case 'assistant_message_start':
        m.metadata.runGroupId = d.runGroupId
        break
      case 'text':
        if (options.immediateText) appendText(m, d.content, c)
        else enqueue(m, d.content, c)
        break
      case 'thinking':
        flushTextQueue(m, c)
        m.metadata.thinking = (m.metadata.thinking || '') + d.content
        appendSeg(m, d.content, 'thinking')
        break
      case 'tool_call_delta': {
        flushTextQueue(m, c)
        if (!m.toolCalls) m.toolCalls = []
        const ex = m.toolCalls.find((t: any) => t.id === d.toolCallId)
        if (ex) {
          ex.name = d.toolName || ex.name
          ex.inputText = (ex.inputText || '') + String(d.inputDelta || '')
        } else {
          m.toolCalls.push({ id: d.toolCallId, name: d.toolName || 'tool', input: {}, inputText: String(d.inputDelta || '') })
        }
        pushTool(m, d.toolCallId)
        break
      }
      case 'tool_call': { flushTextQueue(m, c); if (!m.toolCalls) m.toolCalls = []; let inp = d.input; if (typeof inp === 'string') try { inp = JSON.parse(inp) } catch {}; const ex = m.toolCalls.find((t: any) => t.id === d.toolCallId); if (ex) { ex.name = d.toolName; ex.input = inp; delete ex.inputText } else m.toolCalls.push({ id: d.toolCallId, name: d.toolName, input: inp }); pushTool(m, d.toolCallId); break }
      case 'tool_result': if (m.toolCalls) { const tc = m.toolCalls.find((t: any) => t.id === d.toolCallId); if (tc) tc.result = d.result }; break
      case 'search_results': {
        const searchTool = d.toolCallId && m.toolCalls?.find((tc: any) => tc.id === d.toolCallId)
        if (searchTool) searchTool.searchResults = d
        else {
          const fallbackTool = m.toolCalls?.find((tc: any) => tc.name === 'yarc_search_papers' && (!tc.input?.action || tc.input.action === 'search') && !tc.searchResults)
          if (fallbackTool) fallbackTool.searchResults = d
        }
        break
      }
      case 'citation': if (!m.metadata.citations) m.metadata.citations = []; m.metadata.citations.push({ pageNumber: d.pageNumber, text: d.text }); break
      case 'session_state':
        m.metadata.sessionState = { model: d.model, thinkingLevel: d.thinkingLevel };
        if (d.models?.length) m.metadata.availableModels = d.models;
        break;
      case 'compaction_start': {
        m.metadata.compactionStatus = 'running'
        m.content = '正在压缩上下文…'
        m.metadata.segments = [{ type: 'text', text: m.content }]
        break
      }
      case 'compaction_complete': {
        const before = Number(d.tokensBefore || 0)
        const after = typeof d.estimatedTokensAfter === 'number' ? d.estimatedTokensAfter : null
        m.metadata.compactionStatus = 'completed'
        m.metadata.compactionSummary = d.summary
        m.content = after === null
          ? `上下文压缩完成（压缩前 ${before.toLocaleString()} tokens）`
          : `上下文压缩完成（${before.toLocaleString()} → ${after.toLocaleString()} tokens）`
        m.metadata.segments = [{ type: 'text', text: m.content }]
        break
      }
      case 'branch_summary': {
        m.metadata.isBranchSummary = true
        m.metadata.branchSummary = d.summary
        m.metadata.branchSummaryLabel = d.label
        m.content = d.summary || '分支摘要已创建'
        m.metadata.segments = [{ type: 'branch_summary', text: d.summary || '' }]
        break
      }
      case 'context_usage':
        if (c === currentConvId.value) {
          currentContextUsage.value = {
            tokens: d.tokens ?? null,
            contextWindow: Number(d.contextWindow || 0),
            percent: d.percent ?? null,
            model: d.model,
          }
        }
        break;
      case 'agent_interaction_request': {
        // Notifications are transient toasts. Replaying a buffered run must not
        // re-show every notice (e.g. one per compaction) already emitted.
        if (options.replay && d.kind === 'notification') break
        const isNew = !interactions.value[d.requestId]
        interactions.value[d.requestId] = d
        if (d.kind === 'notification') {
          window.setTimeout(() => dismissInteraction(d.requestId), 6000)
        } else if ((!currentConvId.value || d.conversationId === currentConvId.value)
          && (!currentBranchId.value || d.branchId === currentBranchId.value)
          && !hiddenInteractionIds.value.has(d.requestId)) {
          activeInteractionId.value = d.requestId
          if (!options.replay && isNew) notifyInBackground('question', d.requestId)
        }
        break
      }
      case 'agent_interaction_resolved':
        dismissInteraction(d.requestId);
        if (d.reason === 'timeout') chatError.value = 'Agent 交互请求已超时，已按取消处理。';
        break;
      case 'error': { flushTextQueue(m, c); const t = `❌ ${d.message}`; m.content += m.content ? `\n\n${t}` : t; if (c === currentConvId.value) chatError.value = d.message; appendSeg(m, t, 'error'); break }
      case 'runtime_state':
        runtimeState.value = d.state || ''
        if (Array.isArray(d.commands)) runtimeCommands.value = d.commands
        break
      // UI Context bridge events
      case 'agent_ui_status': {
        if (!d.key) break
        const next = { ...uiStatus.value }
        if (d.text) next[d.key] = d.text
        else delete next[d.key]
        uiStatus.value = next
        break
      }
      case 'agent_ui_widget': {
        if (!d.key) break
        const next = { ...uiWidgets.value }
        if (d.lines?.length || d.surfaceId) next[d.key] = { lines: d.lines || [], placement: d.placement || 'aboveEditor', surfaceId: d.surfaceId }
        else delete next[d.key]
        uiWidgets.value = next
        break
      }
      case 'agent_ui_footer': uiFooterText.value = d.text || ''; uiFooterSurfaceId.value = d.surfaceId || ''; break
      case 'agent_ui_header': uiHeaderLines.value = d.lines || []; uiHeaderSurfaceId.value = d.surfaceId || ''; break
      case 'agent_ui_title': {
        uiTitle.value = d.title || ''
        if (d.title) document.title = `${d.title} - YARC`
        break
      }
      case 'agent_ui_editor_set_text':
      case 'agent_ui_editor_paste':
        if (typeof d.text === 'string' && Number(d.revision || 0) >= composerRevision) {
          composerRevision = Number(d.revision || composerRevision)
          composerUpdate.value = {
            text: d.text,
            selectionStart: Number.isFinite(d.selectionStart) ? Number(d.selectionStart) : d.text.length,
            selectionEnd: Number.isFinite(d.selectionEnd) ? Number(d.selectionEnd) : d.text.length,
            revision: composerRevision,
          }
        }
        break
      case 'agent_ui_editor_submit':
        if (typeof d.text === 'string' && d.text.trim() && !isStreaming.value) void sendMessage(d.text)
        break
      case 'agent_ui_tools_expanded': toolsExpanded.value = !!d.expanded; break
      case 'agent_ui_working': uiWorking.value = d.reset ? {} : { ...uiWorking.value, ...d }; break
      case 'agent_ui_tui_open':
        if (d.surface?.surfaceId) {
          tuiSurfaces.value = { ...tuiSurfaces.value, [d.surface.surfaceId]: d.surface }
          if (d.surface.kind === 'header') uiHeaderSurfaceId.value = d.surface.surfaceId
          else if (d.surface.kind === 'footer') uiFooterSurfaceId.value = d.surface.surfaceId
          else if (d.surface.kind === 'widget' && d.surface.hostKey) {
            uiWidgets.value = {
              ...uiWidgets.value,
              [d.surface.hostKey]: {
                lines: [],
                placement: d.surface.placement || 'aboveEditor',
                surfaceId: d.surface.surfaceId,
              },
            }
          }
        }
        break
      case 'agent_ui_tui_output': {
        const surface = tuiSurfaces.value[d.surfaceId]
        if (surface && Number(d.revision || 0) >= surface.revision) {
          tuiSurfaces.value = { ...tuiSurfaces.value, [d.surfaceId]: { ...surface, revision: d.revision, ansi: d.ansi, plainText: d.plainText, hidden: !!d.hidden } }
        }
        break
      }
      case 'agent_ui_tui_close': {
        const next = { ...tuiSurfaces.value }
        delete next[d.surfaceId]
        tuiSurfaces.value = next
        for (const [key, widget] of Object.entries(uiWidgets.value)) {
          if (widget.surfaceId === d.surfaceId) {
            const widgets = { ...uiWidgets.value }
            delete widgets[key]
            uiWidgets.value = widgets
          }
        }
        if (uiFooterSurfaceId.value === d.surfaceId) uiFooterSurfaceId.value = ''
        if (uiHeaderSurfaceId.value === d.surfaceId) uiHeaderSurfaceId.value = ''
        break
      }
      case 'agent_ui_theme_request': {
        window.dispatchEvent(new CustomEvent('yarc-theme-request', { detail: { theme: d.theme } }))
        break
      }
    }
  }

  // ── Stream reconnection ──────────────────────────────────────────

  const attachStream = async (convId: string): Promise<boolean> => {
    if (activeStreams.has(convId)) { syncStream(); return true }
    const wasDetached = detachedStreams.has(convId)

    let r: any
    try { r = await api.getStreamingMessage(convId) }
    catch {
      if (wasDetached && currentConvId.value === convId) scheduleStreamReconnect(convId)
      syncStream()
      return false
    }

    if (currentConvId.value !== convId) return false

    const sm = r.message as Message | null
    if (!sm?.id) {
      if (wasDetached && !r.preparing) {
        // The producer may have completed between the REST probe and the
        // attach socket. Reload canonical messages so the detached view does
        // not retain a pre-completion snapshot.
        detachedStreams.delete(convId)
        const bid = currentBranchId.value
        if (bid) {
          branchCache.value.delete(bid)
          await loadBranchMsgs(convId, bid, true)
          await loadContextUsage(convId, bid)
        }
      }
      syncStream()
      if (r.preparing && currentConvId.value === convId) scheduleStreamReconnect(convId, 500)
      return false
    }

    const bid = (sm as any).branchId || currentBranchId.value
    const replayEvents = Array.isArray(r.events) ? r.events : []
    const excludedMessageIds = new Set<string>(Array.isArray(r.excludedMessageIds) ? r.excludedMessageIds : [])
    const isExcludedEvent = (event: { messageId?: string; assistantMessageId?: string }) =>
      excludedMessageIds.has(event.assistantMessageId || event.messageId || '')
    const recoveredUser = r.userMessage as Message | null | undefined
    const recoveredUserEntryId = recoveredUser?.id
      ? replayEvents.find((event: any) => event?.type === 'pi_user_entry' && event.messageId === recoveredUser.id)?.entryId
      : null
    let msgRef: Message = {
      id: sm.id,
      conversationId: sm.conversationId || convId,
      branchId: bid || null,
      role: 'assistant',
      content: '',
      toolCalls: null,
      metadata: { ...(sm.metadata || {}), pending: true, segments: [], streamStatus: 'streaming' },
      createdAt: sm.createdAt || new Date().toISOString(),
    }

    if (bid) {
      currentBranchId.value = bid
      const arr = branchCache.value.get(bid) || []
      const replayAssistantIds = new Set<string>([sm.id])
      for (const event of replayEvents) {
        if (event?.type === 'assistant_message_start' && typeof event.messageId === 'string') replayAssistantIds.add(event.messageId)
        if (typeof event?.assistantMessageId === 'string') replayAssistantIds.add(event.assistantMessageId)
      }

      // Rebuild the active run from the REST snapshot. This also handles a
      // reconnect on the same page: previously rendered temporary assistant
      // messages must not receive the full replay a second time.
      for (const messageId of replayAssistantIds) {
        cancelTextQueue(textQueues.get(messageId))
        textQueues.delete(messageId)
        assistantEntryAliases.delete(messageId)
      }
      const retained = arr.filter(message => !replayAssistantIds.has(message.id) && !excludedMessageIds.has(message.id))

      // The optimistic user message only lived in the old page. Restore it on
      // refresh unless Pi JSONL has already supplied its canonical entry.
      if (recoveredUser?.id && !excludedMessageIds.has(recoveredUser.id) && !retained.some(m => m.id === recoveredUserEntryId)) {
        reconcilePendingUserMessage(retained, recoveredUser)
      }

      // context_compact may have abandoned the run's original assistant. The
      // root ID still identifies the transport, but is no longer a display row.
      if (!excludedMessageIds.has(sm.id)) retained.push(msgRef)
      branchCache.value.set(bid, [...retained])
      msgRef = branchCache.value.get(bid)!.find(message => message.id === sm.id) || msgRef
    }

    // Own the conversation's stream before hydrating: a long replay is applied
    // in slices, and between slices the user can switch conversations, stop the
    // run or trigger another attach. Each of those must see this attach.
    const attachToken = beginStreamConnection(convId)
    markActive(convId, sm.id)

    const attachAbort = new AbortController()
    abortControllers.get(convId)?.abort()
    abortControllers.set(convId, attachAbort)
    const clearAttachController = () => {
      if (abortControllers.get(convId) === attachAbort) abortControllers.delete(convId)
    }
    const ownsReplay = () => !attachAbort.signal.aborted
      && ownsStreamConnection(convId, attachToken)
      && currentConvId.value === convId
      && activeStreams.get(convId) === sm.id
    // Release the claim made above. A conversation switch has already taken
    // the connection over and needs nothing more. An interruption that left it
    // with this attach (the socket's abort signal, as after a failed stop
    // request) reconnects like a closed socket does, unless a reconnect is
    // already pending. A replay that threw never retries: it would fail the
    // same way and download the whole run again each time.
    const abandonReplay = (reconnect: boolean) => {
      clearAttachController()
      if (!ownsStreamConnection(convId, attachToken)) return false
      invalidateStreamConnection(convId)
      markInactive(convId, sm.id)
      if (reconnect && currentConvId.value === convId && !streamReconnectTimers.has(convId)) {
        scheduleStreamReconnect(convId, 1500)
      }
      return false
    }

    // Hydrate everything already buffered, then attach after that cursor. Only
    // genuinely new deltas use the typing animation. A short replay is applied
    // in one pass; a long one yields to the page every REPLAY_SLICE_MS so the
    // tab keeps painting and answering input instead of freezing.
    let replaySequence = 0
    let streamFailed = false
    let hasAnswerText = false
    if (convId === currentConvId.value) streamingContent.value = ''
    try {
      let sliceStart = performance.now()
      for (let index = 0; index < replayEvents.length; index++) {
        if (index > 0 && index % REPLAY_SLICE_CHECK_EVENTS === 0 && performance.now() - sliceStart >= REPLAY_SLICE_MS) {
          await yieldToMain()
          if (!ownsReplay()) return abandonReplay(true)
          sliceStart = performance.now()
        }
        const event = replayEvents[index]
        replaySequence = Math.max(replaySequence, Number(event?.eventSequence || 0))
        // Advance the cursor even for discarded old-path messages; otherwise
        // attaching the socket would replay them again below the compact summary.
        if (isExcludedEvent(event)) continue
        if (event?.type === 'pi_user_entry') {
          applyPiUserEntry(event, bid)
        } else if (event?.type === 'pi_assistant_entry') {
          msgRef = applyPiAssistantEntry(event, bid, msgRef)
        } else {
          if (event?.type === 'error') streamFailed = true
          if (event?.type === 'text' && event.content) hasAnswerText = true
          applyEvent(event, msgRef, convId, { immediateText: true, replay: true })
        }
      }
    } catch (err) {
      abandonReplay(false)
      throw err
    }
    if (replaySequence > 0) streamEventSequences.set(sm.id, replaySequence)
    else streamEventSequences.delete(sm.id)

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/api/chat?conversation_id=${convId}`)
    let streamCompleted = false
    let attachedToActiveStream = false
    attachAbort.signal.addEventListener('abort', () => ws.close())
    ws.onopen = () => {
      if (attachAbort.signal.aborted || currentConvId.value !== convId || !ownsStreamConnection(convId, attachToken)) {
        ws.close()
        return
      }
      ws.send(JSON.stringify({
        type: 'attach',
        messageId: sm.id,
        afterSequence: streamEventSequences.get(sm.id) || 0,
      }))
    }
    ws.onmessage = (ev) => {
      if (streamCompleted) return
      try {
        const d = JSON.parse(ev.data)
        if (currentConvId.value !== convId || !ownsStreamConnection(convId, attachToken)) {
          ws.close()
          return
        }
        if (d.type === 'stream_start') {
          // If the stream vanished between the probe and attach, the server
          // omits branchId and sends a synthetic done with no outcome.
          attachedToActiveStream = typeof d.branchId === 'string'
          return
        }
        if (!isCurrentRuntimeEvent(d)) return
        if (!acceptStreamEvent(sm.id, d)) return
        if (d.type === 'done') {
          streamCompleted = true
          if (attachedToActiveStream && recoveredUser && hasAnswerText && !streamFailed) {
            notifyInBackground('answer', sm.id)
          }
          flushTextQueue(msgRef, convId)
          flushBranchTextQueues(bid, convId)
          detachedStreams.delete(convId)
          streamEventSequences.delete(sm.id)
          ws.close(); return
        }
        if (isExcludedEvent(d)) return
        if (d.type === 'pi_user_entry') {
          applyPiUserEntry(d, bid)
          return
        }
        if (d.type === 'pi_assistant_entry') {
          msgRef = applyPiAssistantEntry(d, bid, msgRef)
          return
        }
        if (d.type === 'error') streamFailed = true
        if (d.type === 'text' && d.content) hasAnswerText = true
        applyEvent(d, msgRef, convId)
      } catch {}
    }
    ws.onerror = () => { /* onclose handles retry/reload */ }
    ws.onclose = () => {
      clearAttachController()
      if (!ownsStreamConnection(convId, attachToken)) return
      invalidateStreamConnection(convId)
      markInactive(convId, sm.id)
      if (currentConvId.value !== convId) return
      if (streamCompleted && !streamFailed) {
        if (bid) {
          branchCache.value.delete(bid)
          loadBranchMsgs(convId, bid).then(() => {
            detectSubagentRuns().catch(() => {})
            return loadContextUsage(convId, bid)
          }).catch(() => {})
        }
      } else if (streamCompleted) {
        // The backend sends terminal `done` after Pi has finished writing the
        // session, so reconcile failed reconnects with canonical JSONL too.
        // This is what makes a message editable after a refresh during an
        // errored turn instead of leaving its temporary pending ID in cache.
        finalizeFailedStream(convId, bid, msgRef)
        if (bid) {
          loadBranchMsgs(convId, bid, true)
            .then(() => loadContextUsage(convId, bid))
            .catch(() => {})
        }
      } else if (currentConvId.value === convId) {
        scheduleStreamReconnect(convId, navigator.onLine === false ? 5000 : 1500)
      }
    }
    return true
  }

  const stopStreaming = async () => {
    const c = currentConvId.value, m = streamingMessageId.value || (c ? activeStreams.get(c) : '') || ''
    if (!c || !m) { syncStream(); return }

    // Keep the WebSocket and local streaming state alive until the backend has
    // drained Pi's abort events. This lets the live `Request aborted` message
    // and terminal `done` event reach the current page, and prevents the next
    // prompt from racing the still-settling Pi session.
    for (const [requestId, interaction] of Object.entries(interactions.value)) {
      if (interaction.streamMessageId === m) dismissInteraction(requestId)
    }
    refreshActiveInteraction()

    try {
      await api.stopStreamingMessage(c, m)
    } catch (err) {
      // If the stop request itself fails, fall back to the old local cleanup so
      // a broken connection cannot leave the composer permanently blocked.
      const bid = currentBranchId.value
      if (bid) {
        const arr = branchCache.value.get(bid) || []
        for (const message of arr) {
          if (!message.metadata?.pending) continue
          if (message.id === m || message.role === 'user') {
            message.metadata.pending = false
            if (message.id === m) message.metadata.streamStatus = 'failed'
          }
        }
        branchCache.value.set(bid, [...arr])
      }
      abortControllers.get(c)?.abort()
      abortControllers.delete(c)
      markInactive(c, m)
      chatError.value = (err as Error).message || '停止生成失败'
    }
  }

  return {
    conversations, currentConvId, messages, historyLoading, models, modelsError, chatError, pendingPrompt, composerUpdate, currentContextUsage,
    currentModel, reasoningEffort, isStreaming, streamingConvId, streamingMessageId, streamingContent,
    pdfContext, currentBranchId, branchCache, interactions, activeInteractionId, activeInteraction,
    notificationInteractions, btwItems, btwPanelOpen,
    uiStatus, uiWidgets, uiFooterText, uiFooterSurfaceId, uiHeaderLines, uiHeaderSurfaceId, uiTitle, uiWorking, toolsExpanded,
    runtimeCommands, runtimeState, tuiSurfaces,
    activeSubagentRuns,
    conversationScope, conversationWorkspaceProjectId, checkingReferences, registerReferenceCheck,
    setCurrentModel, setReasoningEffort, fetchConversations, setConversationScope, fetchModels,
    createConversation, renameConversation, deleteConversation, selectConversation,
    sendMessage, stopStreaming, selectVariant, respondInteraction, dismissInteraction,
    hideInteraction, openInteraction, questionnaireForTool,
    loadRuntimeSnapshot, syncComposer, getRuntimeAutocomplete, applyRuntimeAutocomplete, sendTuiInput, resizeTui, closeTui,
    askBtw, cancelBtw, insertBtwAnswer, sendBtwAsMainMessage, handleBtwEvent, clearBtwItems,
  }
})
