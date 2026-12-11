/**
 * In-memory buffer for active stream events.
 *
 * - Events are written here during streaming (fast, no DB round-trips).
 * - Adjacent text/thinking/tool-argument deltas are coalesced into one replay
 *   event. Live subscribers still receive every delta.
 * - Once a tool call's complete input arrives (tool_call), the argument deltas
 *   streamed before it are emptied in the replay log, so a reconnecting page
 *   does not download the same arguments twice.
 * - A terminal-surface snapshot (agent_ui_tui_output) replaces the previous
 *   snapshot of the same surface: each one is a complete screen.
 * - tool_call and citation events are stored immediately.
 * - done is emitted only by complete()/fail() after final persistence.
 * - The crash journal is persisted only when its recovery state changes
 *   (start, commit mappings, context moves) plus a slow heartbeat, never
 *   per delta.
 * - Frontend can replay from REST or attach live subscribers for reconnection.
 */

export interface StreamUserMessage {
  id: string
  conversationId: string
  branchId: string
  role: 'user'
  content: string
  toolCalls: null
  metadata: Record<string, unknown>
  createdAt: string
}

export interface StreamEntry {
  events: Array<unknown & { eventSequence?: number }> // All sequenced events for replay
  content: string             // Accumulated text content
  thinking: string            // Accumulated thinking content
  toolCalls: Array<{ id: string; name: string; input: unknown; result?: string }>
  citations: Array<{ pageNumber: number; text: string }>
  segments: Array<{ type: 'text' | 'thinking' | 'error'; text: string } | { type: 'tool'; toolCallId: string }>
  status: 'streaming' | 'completed' | 'failed'
  conversationId: string
  originalConversationId: string
  branchId?: string
  userMessage?: StreamUserMessage
  source: 'user' | 'extension' | 'command' | 'continuation'
  initialLeafId?: string | null
  sessionFile?: string
  eventSequence: number
  createdAt: number           // Stream creation timestamp
  updatedAt: number           // Last producer activity / heartbeat timestamp
}

export interface StreamJournalContext {
  source?: StreamEntry['source']
  initialLeafId?: string | null
  sessionFile?: string
}

export type FlushFn = (
  conversationId: string,
  messageId: string,
  events: unknown[],
  finalData: {
    content: string
    thinking?: string
    citations?: Array<{ pageNumber: number; text: string }>
    segments?: Array<{ type: 'text' | 'thinking' | 'error'; text: string } | { type: 'tool'; toolCallId: string }>
    toolCalls?: Array<{ id: string; name: string; input: unknown; result?: string }>
    status: 'streaming' | 'completed' | 'failed'
  }
) => Promise<void>

type StreamSubscriber = (event: unknown) => void

// Fields that decide which assistant message, segment and tool call a delta
// lands in. Two deltas can merge only when all of them match.
const DELTA_IDENTITY_KEYS = ['type', 'assistantMessageId', 'conversationId', 'branchId', 'runGroupId', 'toolCallId'] as const

type DeltaField = 'content' | 'inputDelta'
type StoredEvent = Record<string, unknown> & { eventSequence?: number }

/** The field a streamed delta accumulates in, or null for any other event. */
const deltaField = (event: unknown): DeltaField | null => {
  const value = event as any
  if ((value?.type === 'text' || value?.type === 'thinking') && typeof value.content === 'string') return 'content'
  if (value?.type === 'tool_call_delta' && typeof value.inputDelta === 'string' && typeof value.toolCallId === 'string') return 'inputDelta'
  return null
}

/**
 * Per-type event counts and serialized sizes of a replay, largest first.
 * Reports sizes only, never content; used to explain an unusually large replay.
 */
export const summarizeReplay = (events: readonly unknown[], limit = 6): string => {
  const totals = new Map<string, { count: number; bytes: number }>()
  for (const event of events) {
    const type = String((event as any)?.type || 'unknown')
    const total = totals.get(type) || { count: 0, bytes: 0 }
    total.count += 1
    total.bytes += JSON.stringify(event)?.length || 0
    totals.set(type, total)
  }
  return [...totals]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, limit)
    .map(([type, { count, bytes }]) => `${type} x${count} ${Math.round(bytes / 1024)}KB`)
    .join(', ')
}

export class StreamBuffer {
  private streams = new Map<string, StreamEntry>()
  private textBuffers = new Map<string, string[]>()
  private thinkBuffers = new Map<string, string[]>()
  private flushTimers = new Map<string, ReturnType<typeof setInterval>>()
  private subscribers = new Map<string, Set<StreamSubscriber>>()
  private persistedSnapshots = new Map<string, { signature: string; at: number }>()
  private persistChains = new Map<string, Promise<void>>()
  // Per-delta sequence offsets inside a coalesced event. Kept outside the
  // event so it is not serialized into replay responses or the journal.
  private deltaParts = new WeakMap<object, Array<{ sequence: number; offset: number }>>()
  // Stored argument deltas of tool calls whose complete input has not arrived
  // yet, by toolCallId. Released (and emptied) by the matching tool_call.
  private pendingToolDeltas = new WeakMap<StreamEntry, Map<string, StoredEvent[]>>()
  // Newest stored screen snapshot of each terminal surface, by surfaceId.
  private surfaceOutputs = new WeakMap<StreamEntry, Map<string, StoredEvent>>()
  private flushFn: FlushFn
  private flushIntervalMs: number
  private timeoutMs: number
  private journalRefreshMs: number

  constructor(opts: { flushFn: FlushFn; flushIntervalMs?: number; timeoutMs?: number; journalRefreshMs?: number }) {
    this.flushFn = opts.flushFn
    this.flushIntervalMs = opts.flushIntervalMs ?? 2000
    // Keeps a long-running journal's mtime fresh for stale-file cleanup.
    this.journalRefreshMs = opts.journalRefreshMs ?? 10 * 60 * 1000
    this.timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000
  }

  /** Start a new stream and durably create its in-flight journal. */
  async start(
    messageId: string,
    conversationId: string,
    branchId?: string,
    userMessage?: StreamUserMessage,
    journal: StreamJournalContext = {},
  ): Promise<void> {
    this.streams.set(messageId, {
      events: [],
      content: '',
      thinking: '',
      toolCalls: [],
      citations: [],
      segments: [],
      status: 'streaming',
      conversationId,
      originalConversationId: conversationId,
      branchId,
      userMessage,
      source: journal.source || 'user',
      initialLeafId: journal.initialLeafId,
      sessionFile: journal.sessionFile,
      eventSequence: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    this.textBuffers.set(messageId, [])
    this.thinkBuffers.set(messageId, [])

    // Periodic flush for text/thinking buffers
    const timer = setInterval(() => {
      this.flushTextBuffer(messageId).catch(() => {})
    }, this.flushIntervalMs)
    this.flushTimers.set(messageId, timer)

    // A brand-new Pi Session may defer materializing its JSONL file until the
    // first assistant message. Await this barrier before model/Worker setup.
    try {
      await this.persistSnapshot(messageId, 'streaming')
    } catch (err) {
      clearInterval(timer)
      this.flushTimers.delete(messageId)
      this.streams.delete(messageId)
      this.textBuffers.delete(messageId)
      this.thinkBuffers.delete(messageId)
      this.persistedSnapshots.delete(messageId)
      this.persistChains.delete(messageId)
      throw err
    }
  }

  /** Append and sequence an event. Returns the exact replayable event. */
  append(messageId: string, event: unknown): (unknown & { eventSequence?: number }) | undefined {
    const entry = this.streams.get(messageId)
    if (!entry) return undefined

    entry.updatedAt = Date.now()
    const evt = event as any

    // A producer-level done only means its generator reached a terminal yield.
    // complete()/fail() owns the terminal signal after persistence.
    if (evt.type === 'done') return undefined

    const sequenced = this.sequenceEvent(entry, event)
    if (!this.coalesceDelta(entry, sequenced)) {
      // Store a copy so later merging or trimming never mutates an object
      // that was already handed to live subscribers.
      const field = deltaField(sequenced)
      const stored: StoredEvent = field ? { ...sequenced } : sequenced
      if (evt.type === 'agent_ui_tui_output') this.supersedeSurfaceOutput(entry, stored)
      entry.events.push(stored)
      if (field === 'inputDelta') this.trackToolDelta(entry, stored)
    }
    if (evt.type === 'tool_call') this.releaseToolDeltas(entry, evt.toolCallId)
    else if (evt.type === 'agent_ui_tui_close') this.surfaceOutputs.get(entry)?.delete(String(evt.surfaceId))

    if ((evt.type === 'pi_user_entry' || evt.type === 'pi_assistant_entry') && typeof evt.sessionFile === 'string') {
      entry.sessionFile = evt.sessionFile
    }

    if (evt.type === 'text') {
      entry.content += evt.content
      const lastSegment = entry.segments[entry.segments.length - 1]
      if (lastSegment?.type === 'text') lastSegment.text += evt.content
      else entry.segments.push({ type: 'text', text: evt.content })
    } else if (evt.type === 'thinking') {
      entry.thinking += evt.content
      const lastSegment = entry.segments[entry.segments.length - 1]
      if (lastSegment?.type === 'thinking') {
        lastSegment.text += evt.content
      } else {
        let phaseThinking: { text: string } | undefined
        for (let index = entry.segments.length - 1; index >= 0; index--) {
          const segment = entry.segments[index]
          if (segment.type === 'tool') break
          if (segment.type === 'thinking') {
            phaseThinking = segment
            break
          }
        }
        if (phaseThinking) phaseThinking.text += `\n\n${evt.content}`
        else entry.segments.push({ type: 'thinking', text: evt.content })
      }
    } else if (evt.type === 'tool_call') {
      let input: unknown = evt.input
      try { input = JSON.parse(evt.input) } catch {}
      const existing = entry.toolCalls.find((tool) => tool.id === evt.toolCallId)
      if (existing) { existing.name = evt.toolName; existing.input = input }
      else entry.toolCalls.push({ id: evt.toolCallId, name: evt.toolName, input })
      if (!entry.segments.some(segment => segment.type === 'tool' && segment.toolCallId === evt.toolCallId)) {
        entry.segments.push({ type: 'tool', toolCallId: evt.toolCallId })
      }
    } else if (evt.type === 'tool_result') {
      const toolCall = entry.toolCalls.find(tool => tool.id === evt.toolCallId)
      if (toolCall) toolCall.result = evt.result
    } else if (evt.type === 'citation') {
      entry.citations.push({ pageNumber: evt.pageNumber, text: evt.text })
    }

    this.notify(messageId, sequenced)
    // Commit mappings are recovery barriers and must not wait for the periodic
    // snapshot timer; recovery uses them to avoid duplicating canonical turns.
    if (evt.type === 'pi_user_entry' || evt.type === 'pi_assistant_entry') {
      void this.persistSnapshot(messageId, 'streaming').catch(() => {})
    }
    return sequenced
  }

  /** Complete the stream: flush everything to DB and clean up. */
  async complete(messageId: string): Promise<void> {
    const entry = this.streams.get(messageId)
    if (!entry) return

    // Stop timer
    const timer = this.flushTimers.get(messageId)
    if (timer) { clearInterval(timer); this.flushTimers.delete(messageId) }

    // Flush remaining text/thinking
    this.flushTextBufferSync(messageId)

    entry.status = 'completed'

    await this.persistSnapshot(messageId, 'completed')

    this.notify(messageId, this.sequenceEvent(entry, { type: 'done' }))

    // Clean up
    this.streams.delete(messageId)
    this.textBuffers.delete(messageId)
    this.thinkBuffers.delete(messageId)
    this.subscribers.delete(messageId)
    this.persistedSnapshots.delete(messageId)
    this.persistChains.delete(messageId)
  }

  /** Mark stream as failed: flush with current content and clean up. */
  async fail(messageId: string, error?: string): Promise<void> {
    const entry = this.streams.get(messageId)
    if (!entry) return

    const timer = this.flushTimers.get(messageId)
    if (timer) { clearInterval(timer); this.flushTimers.delete(messageId) }
    this.flushTextBufferSync(messageId)

    entry.status = 'failed'
    if (error) {
      const text = `❌ ${error}`
      entry.content += entry.content ? `\n\n${text}` : text
      entry.segments.push({ type: 'error', text })
      const errorEvent = this.sequenceEvent(entry, { type: 'error', message: error })
      entry.events.push(errorEvent)
      this.notify(messageId, errorEvent)
    }
    await this.persistSnapshot(messageId, 'failed')

    this.notify(messageId, this.sequenceEvent(entry, { type: 'done' }))

    this.streams.delete(messageId)
    this.textBuffers.delete(messageId)
    this.thinkBuffers.delete(messageId)
    this.subscribers.delete(messageId)
    this.persistedSnapshots.delete(messageId)
    this.persistChains.delete(messageId)
  }

  /** Subscribe to live events for an active stream. */
  subscribe(messageId: string, subscriber: StreamSubscriber): () => void {
    let subscribers = this.subscribers.get(messageId)
    if (!subscribers) {
      subscribers = new Set()
      this.subscribers.set(messageId, subscribers)
    }
    subscribers.add(subscriber)
    return () => {
      subscribers?.delete(subscriber)
      if (subscribers?.size === 0) this.subscribers.delete(messageId)
    }
  }

  /** Get the current state of a stream (for REST API replay). */
  get(messageId: string): StreamEntry | undefined {
    return this.streams.get(messageId)
  }

  /** Get a stable sequenced replay snapshot after the supplied cursor. */
  getEvents(messageId: string, afterSequence = 0): Array<unknown & { eventSequence?: number }> {
    const entry = this.streams.get(messageId)
    if (!entry) return []
    const replay: Array<unknown & { eventSequence?: number }> = []
    for (const event of entry.events) {
      if (Number(event.eventSequence || 0) <= afterSequence) continue
      const parts = this.deltaParts.get(event as object)
      if (!parts || parts[0].sequence > afterSequence) {
        replay.push(event)
        continue
      }
      // The cursor falls inside a coalesced delta. Replay only the suffix the
      // client has not seen yet so text is never applied twice.
      const next = parts.find(part => part.sequence > afterSequence)
      const field = deltaField(event)
      if (next && field) {
        const suffix: StoredEvent = {
          ...(event as StoredEvent),
          [field]: String((event as StoredEvent)[field]).slice(next.offset),
        }
        replay.push(suffix)
      }
    }
    return replay
  }

  /** Check if a stream is active. */
  has(messageId: string): boolean {
    return this.streams.has(messageId)
  }

  /** Update the canonical owner after an extension-driven branch/session switch. */
  updateContext(messageId: string, conversationId: string, branchId: string): void {
    const entry = this.streams.get(messageId)
    if (!entry) return
    entry.conversationId = conversationId
    entry.branchId = branchId
    if (entry.userMessage) {
      entry.userMessage.conversationId = conversationId
      entry.userMessage.branchId = branchId
    }
    entry.updatedAt = Date.now()
  }

  /** Refresh producer liveness without emitting a user-visible event. */
  touch(messageId: string): void {
    const entry = this.streams.get(messageId)
    if (entry) entry.updatedAt = Date.now()
  }

  /** Clean up timed-out streams. */
  async cleanup(): Promise<void> {
    const now = Date.now()
    for (const [messageId, entry] of this.streams) {
      if (now - entry.updatedAt > this.timeoutMs) {
        await this.fail(messageId, 'Stream timed out')
      }
    }
  }

  /**
   * Merge an adjacent text/thinking/tool-argument delta for the same assistant
   * (and tool call) into the previous stored event. Live subscribers still
   * receive every delta; only the replay log shrinks. Only adjacent events
   * merge: the merged event takes the last sequence of its range, so merging
   * across another event would break the log's sequence order.
   */
  private coalesceDelta(entry: StreamEntry, event: unknown & { eventSequence: number }): boolean {
    const field = deltaField(event)
    if (!field) return false
    const last = entry.events[entry.events.length - 1] as any
    if (!last || deltaField(last) !== field) return false
    const next = event as any
    for (const key of DELTA_IDENTITY_KEYS) {
      if (last[key] !== next[key]) return false
    }
    let parts = this.deltaParts.get(last)
    if (!parts) {
      parts = [{ sequence: Number(last.eventSequence || 0), offset: 0 }]
      this.deltaParts.set(last, parts)
    }
    const previous = String(last[field] ?? '')
    parts.push({ sequence: next.eventSequence, offset: previous.length })
    last[field] = previous + String(next[field] ?? '')
    last.eventSequence = next.eventSequence
    // The tool name can arrive after the first argument delta; the client
    // keeps the newest non-empty one, and so does the merged event.
    if (field === 'inputDelta' && next.toolName) last.toolName = next.toolName
    return true
  }

  private trackToolDelta(entry: StreamEntry, stored: StoredEvent): void {
    let pending = this.pendingToolDeltas.get(entry)
    if (!pending) {
      pending = new Map()
      this.pendingToolDeltas.set(entry, pending)
    }
    const toolCallId = String(stored.toolCallId)
    const deltas = pending.get(toolCallId)
    if (deltas) deltas.push(stored)
    else pending.set(toolCallId, [stored])
  }

  /**
   * tool_call carries the complete input, which replaces whatever the argument
   * deltas built up. Empty those deltas in the replay log instead of removing
   * them: the first one still fixes the tool card's position among the
   * message's segments, and sequences stay untouched.
   */
  private releaseToolDeltas(entry: StreamEntry, toolCallId: unknown): void {
    const pending = this.pendingToolDeltas.get(entry)
    const deltas = pending?.get(String(toolCallId))
    if (!pending || !deltas) return
    pending.delete(String(toolCallId))
    for (const delta of deltas) {
      delta.inputDelta = ''
      this.deltaParts.delete(delta)
    }
  }

  /**
   * Every agent_ui_tui_output carries the whole screen of its surface, and the
   * client replaces the surface state with it. An older snapshot is therefore
   * dead weight for a reconnecting page: keep only the newest per surface.
   * Removing an event leaves a gap in the sequence numbers, which replay
   * cursors already tolerate (they only compare, never count).
   */
  private supersedeSurfaceOutput(entry: StreamEntry, stored: StoredEvent): void {
    if (typeof stored.surfaceId !== 'string') return
    let outputs = this.surfaceOutputs.get(entry)
    if (!outputs) {
      outputs = new Map()
      this.surfaceOutputs.set(entry, outputs)
    }
    const previous = outputs.get(stored.surfaceId)
    if (previous) {
      // The previous snapshot is normally close to the end of the log.
      const index = entry.events.lastIndexOf(previous)
      if (index >= 0) entry.events.splice(index, 1)
    }
    outputs.set(stored.surfaceId, stored)
  }

  private sequenceEvent(entry: StreamEntry, event: unknown): unknown & { eventSequence: number } {
    entry.eventSequence += 1
    return {
      ...((event && typeof event === 'object') ? event as Record<string, unknown> : { value: event }),
      eventSequence: entry.eventSequence,
    }
  }

  private notify(messageId: string, event: unknown): void {
    const subscribers = this.subscribers.get(messageId)
    if (!subscribers?.size) return
    for (const subscriber of [...subscribers]) {
      try { subscriber(event) } catch { subscribers.delete(subscriber) }
    }
  }

  private flushTextOnlySync(messageId: string): void {
    const entry = this.streams.get(messageId)
    const textBuf = this.textBuffers.get(messageId)
    if (!entry || !textBuf?.length) return

    const text = textBuf.join('')
    entry.events.push(this.sequenceEvent(entry, { type: 'text', content: text }))
    const lastSegment = entry.segments[entry.segments.length - 1]
    if (lastSegment?.type === 'text') lastSegment.text += text
    else entry.segments.push({ type: 'text', text })
    textBuf.length = 0
  }

  private flushThinkingBufferSync(messageId: string): void {
    const entry = this.streams.get(messageId)
    const thinkBuf = this.thinkBuffers.get(messageId)
    if (!entry || !thinkBuf?.length) return

    const thinking = thinkBuf.join('')
    entry.events.push(this.sequenceEvent(entry, { type: 'thinking', content: thinking }))
    const lastSegment = entry.segments[entry.segments.length - 1]
    if (lastSegment?.type === 'thinking') {
      lastSegment.text += thinking
    } else {
      // Providers may emit several reasoning blocks between two tool calls.
      // Store one thinking segment for that whole phase so replay and final
      // snapshots match the frontend's single-card presentation.
      let phaseThinking: { text: string } | undefined
      for (let index = entry.segments.length - 1; index >= 0; index--) {
        const segment = entry.segments[index]
        if (segment.type === 'tool') break
        if (segment.type === 'thinking') {
          phaseThinking = segment
          break
        }
      }
      if (phaseThinking) phaseThinking.text += `\n\n${thinking}`
      else entry.segments.push({ type: 'thinking', text: thinking })
    }
    thinkBuf.length = 0
  }

  /** Sync flush of text/thinking buffers into events array. */
  private flushTextBufferSync(messageId: string): void {
    // Channel transitions flush the previous channel immediately, so at most
    // one buffer is normally non-empty here. Keep this deterministic fallback
    // for completion and periodic snapshots.
    this.flushTextOnlySync(messageId)
    this.flushThinkingBufferSync(messageId)
  }

  private buildFinalData(
    entry: StreamEntry,
    status: 'streaming' | 'completed' | 'failed'
  ) {
    return {
      content: entry.content,
      thinking: entry.thinking || undefined,
      citations: entry.citations.length ? entry.citations : undefined,
      segments: entry.segments.length ? entry.segments : undefined,
      toolCalls: entry.toolCalls.length ? entry.toolCalls : undefined,
      status,
    }
  }

  private async persistSnapshot(messageId: string, status: 'streaming' | 'completed' | 'failed'): Promise<void> {
    const previous = this.persistChains.get(messageId) || Promise.resolve()
    const operation = previous.catch(() => {}).then(async () => {
      const entry = this.streams.get(messageId)
      if (!entry) return
      if (status === 'streaming' && entry.status !== 'streaming') return

      // Fallback for snapshots requested before a text-buffer flush has created
      // segment data. Normal text deltas are represented in flushTextBufferSync.
      const hasTextSegment = entry.segments.some((s) => s.type === 'text')
      if (status !== 'failed' && entry.content && !hasTextSegment) {
        entry.segments.push({ type: 'text', text: entry.content })
      }

      const finalData = this.buildFinalData(entry, status)
      if (status === 'streaming') {
        // The crash journal only needs recovery identity and commit barriers.
        // Compare that small state instead of serializing the whole stream,
        // so text/thinking/tool deltas never trigger a disk write.
        const signature = this.journalSignature(entry)
        const persisted = this.persistedSnapshots.get(messageId)
        if (persisted?.signature === signature && Date.now() - persisted.at < this.journalRefreshMs) return
        await this.flushFn(entry.conversationId, messageId, entry.events, finalData)
        this.persistedSnapshots.set(messageId, { signature, at: Date.now() })
        return
      }
      await this.flushFn(entry.conversationId, messageId, entry.events, finalData)
    })

    this.persistChains.set(messageId, operation)
    try {
      await operation
    } finally {
      if (this.persistChains.get(messageId) === operation) this.persistChains.delete(messageId)
    }
  }

  private journalSignature(entry: StreamEntry): string {
    const commits: string[] = []
    for (const event of entry.events) {
      const value = event as any
      if (value?.type === 'pi_user_entry' || value?.type === 'pi_assistant_entry') {
        commits.push(`${value.type}:${value.messageId}:${value.entryId}`)
      }
    }
    return JSON.stringify([
      entry.conversationId, entry.branchId, entry.sessionFile, entry.initialLeafId,
      entry.source, entry.userMessage?.id, commits,
    ])
  }

  /** Async flush (for periodic timer). */
  private async flushTextBuffer(messageId: string): Promise<void> {
    this.flushTextBufferSync(messageId)
    await this.persistSnapshot(messageId, 'streaming')
  }
}
