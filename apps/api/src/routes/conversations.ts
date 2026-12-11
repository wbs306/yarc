import { Hono } from 'hono'
import { prisma } from '@yarc/db'
import { conversationService, getConversationModelSettings, parseConversationModelSettings } from '../services/conversation.service.js'
import { ConversationEntryError, piConversationService } from '../services/pi-conversation.service.js'
import { CONVERSATION_SESSION_KEY } from '../services/pi-session-store.js'
import { piService } from '../services/pi.service.js'
import { streamBuffer } from '../lib/stream-buffer-singleton.js'
import { summarizeReplay } from '../lib/stream-buffer.js'
import { streamingRegistry } from '../lib/streaming-registry.js'
import { chatStreamControl } from '../lib/chat-stream-control.js'
import { agentInteractionRegistry } from '../lib/agent-interaction-registry.js'
import { btwRunRegistry } from '../lib/btw-run-registry.js'
import { sseHub } from '../lib/sse.js'
import { AppError } from '../lib/errors.js'
import type { ChatEvent } from '@yarc/shared'

const conversations = new Hono()

/** Replay responses above this size are logged with a per-event-type breakdown. */
const LARGE_REPLAY_CHARS = 2_000_000

conversations.get('/', async (c) => {
  const projectId = c.req.query('projectId')
  const list = await conversationService.list(projectId === undefined ? {} : { projectId: projectId || null })
  return c.json({ conversations: list })
})

conversations.post('/', async (c) => {
  const body = await c.req.json()
  if (body.modelSettings !== undefined && !parseConversationModelSettings(body.modelSettings)) {
    throw new AppError('INVALID_REQUEST', 'Invalid model settings', 400)
  }
  const conv = await conversationService.create(body)
  return c.json({ conversation: conv }, 201)
})

conversations.get('/:id', async (c) => {
  const id = c.req.param('id')
  const conv = await conversationService.getById(id)
  return c.json({ conversation: conv })
})

conversations.get('/:id/model-settings', async (c) => {
  const conv = await conversationService.getById(c.req.param('id'))
  return c.json({ model: conv.model, modelSettings: getConversationModelSettings(conv.metadata) })
})

conversations.put('/:id/model-settings', async (c) => {
  const settings = parseConversationModelSettings(await c.req.json())
  if (!settings) throw new AppError('INVALID_REQUEST', 'Invalid model settings', 400)
  await conversationService.updateModelSettings(c.req.param('id'), settings)
  return c.json({ modelSettings: settings })
})

conversations.delete('/:id', async (c) => {
  const id = c.req.param('id')
  const conv = await prisma.conversation.findUnique({ where: { id }, select: { piSessionFile: true } })
  const activeStream = streamingRegistry.get(id)
  if (activeStream) chatStreamControl.cancel(activeStream.messageId)
  agentInteractionRegistry.cancelByConversation(id, 'conversation_deleted')
  await piService.disposeConversationRuntime(id, 'conversation_deleted')
  const remainingStream = streamingRegistry.get(id)
  if (remainingStream) {
    chatStreamControl.cancel(remainingStream.messageId)
    await streamingRegistry.waitForMessage(remainingStream.messageId)
    if (streamingRegistry.get(id)) throw new AppError('CONVERSATION_BUSY', 'Conversation is still processing a stream', 409)
  }
  await conversationService.delete(id)
  // Removes sessions/<id>/: the single session file (every branch) and the
  // pi-subagents child sessions stored next to it.
  await piService.deleteConversationSessions(id, conv?.piSessionFile).catch((err) => {
    console.warn(`[Conversations] Failed to delete Pi session files of ${id}:`, (err as Error).message)
  })
  return c.json({ message: 'Deleted' })
})

/** Active-path history of the conversation's single Pi session. */
conversations.get('/:id/messages', async (c) => {
  const id = c.req.param('id')
  await conversationService.getById(id)
  const view = await piConversationService.getView(id)
  return c.json(view)
})

/**
 * Select a path inside the conversation tree (e.g. a sibling variant of a
 * user turn). The selection continues from the newest entry below it.
 */
conversations.put('/:id/selection', async (c) => {
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))
  const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : ''
  if (!entryId) throw new AppError('INVALID_REQUEST', 'entryId is required', 400)
  await conversationService.getById(id)
  if (streamingRegistry.has(id) || piService.isConversationRuntimeBusy(id)) {
    throw new AppError('CONVERSATION_BUSY', '对话正在生成，暂不能切换分支', 409)
  }
  try {
    const { tipId } = await piConversationService.selectEntry(id, entryId)
    piService.followConversationSelection(id, tipId)
  } catch (err) {
    if (err instanceof ConversationEntryError) throw new AppError('NOT_FOUND', err.message, 404)
    throw err
  }
  return c.json(await piConversationService.getView(id))
})

conversations.get('/:id/context-usage', async (c) => {
  const id = c.req.param('id')
  const contextUsage = await piService.getConversationContextUsage(id)
  return c.json({ contextUsage })
})

conversations.put('/:id/title', async (c) => {
  const id = c.req.param('id')
  const { title } = await c.req.json()
  const conv = await conversationService.updateTitle(id, title)
  return c.json({ conversation: conv })
})

conversations.post('/:id/btw', async (c) => {
  const id = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  if (!question) throw new AppError('INVALID_REQUEST', 'question is required', 400)

  const conv = await prisma.conversation.findUnique({ where: { id }, select: { model: true } })
  if (!conv) throw new AppError('NOT_FOUND', 'Conversation not found', 404)

  const run = btwRunRegistry.create(id, CONVERSATION_SESSION_KEY, question)
  sseHub.emit({ type: 'btw_start', runId: run.id, conversationId: id, question, at: run.createdAt })

  ;(async () => {
    try {
      const result = await piService.answerSideQuestion({
        conversationId: id,
        model: typeof body.model === 'string' ? body.model : conv.model || undefined,
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : undefined,
        thinkingEnabled: typeof body.thinkingEnabled === 'boolean'
          ? body.thinkingEnabled
          : (body.reasoningEffort === 'off' ? false : undefined),
        question,
        abortSignal: run.abortController.signal,
        onEvent: (event: ChatEvent) => {
          if (event.type === 'text') {
            run.answer += event.content || ''
            sseHub.emit({ type: 'btw_delta', runId: run.id, content: event.content || '' })
          } else if (event.type === 'thinking') {
            run.thinking += event.content || ''
            sseHub.emit({ type: 'btw_thinking', runId: run.id, content: event.content || '' })
          }
        },
      })
      if (run.status === 'cancelled') {
        sseHub.emit({ type: 'btw_cancelled', runId: run.id })
        return
      }
      btwRunRegistry.complete(run.id, result.answer, result.thinking)
      sseHub.emit({ type: 'btw_done', runId: run.id, answer: result.answer })
    } catch (err) {
      const errorMessage = (err as Error).message || '侧问失败'
      btwRunRegistry.fail(run.id, errorMessage)
      sseHub.emit({ type: 'btw_error', runId: run.id, error: errorMessage })
    }
  })()

  return c.json({ runId: run.id, status: run.status })
})

conversations.get('/:id/btw/runs', async (c) => {
  const id = c.req.param('id')
  const runs = btwRunRegistry.getByConversation(id)
  return c.json({ runs: runs.map(r => ({
    id: r.id,
    question: r.question,
    answer: r.answer,
    thinking: r.thinking || undefined,
    status: r.status,
    error: r.error || undefined,
    createdAt: r.createdAt,
  })) })
})

conversations.post('/:id/btw/:runId/cancel', async (c) => {
  const runId = c.req.param('runId')
  const ok = btwRunRegistry.cancel(runId)
  if (!ok) throw new AppError('NOT_FOUND', 'Run not found or not running', 404)
  sseHub.emit({ type: 'btw_cancelled', runId })
  return c.json({ ok: true })
})

conversations.delete('/:id/btw/:runId', async (c) => {
  const runId = c.req.param('runId')
  btwRunRegistry.delete(runId)
  return c.json({ ok: true })
})

conversations.get('/:id/streaming-message', async (c) => {
  const id = c.req.param('id')
  const activeStream = streamingRegistry.get(id)
  if (activeStream) {
    const bufferedStream = streamBuffer.get(activeStream.messageId)
    if (!bufferedStream) return c.json({ message: null, preparing: true })
    const message = {
      id: activeStream.messageId,
      conversationId: id,
      branchId: bufferedStream.branchId || activeStream.branchId,
      role: 'assistant' as const,
      content: '',
      toolCalls: null,
      metadata: { pending: true, segments: [], streamStatus: 'streaming' },
      createdAt: new Date(bufferedStream?.createdAt || activeStream.startedAt).toISOString(),
    }
    // Capture the replay before reading the Session: every commit in this
    // snapshot is already on disk, even if the producer continues meanwhile.
    const events = streamBuffer.getEvents(activeStream.messageId)
    const replayState = await piConversationService.getStreamReplayState(id, events)
    // Serialized here (instead of c.json) to learn the size without a second
    // pass. A reconnecting page downloads and applies all of it, so an
    // unusually large replay is reported by event type (sizes only).
    const body = JSON.stringify({
      message,
      userMessage: bufferedStream.userMessage || null,
      events,
      ...replayState,
      fromBuffer: true,
    })
    if (body.length >= LARGE_REPLAY_CHARS) {
      console.warn(`[Conversations] Large stream replay for ${id}: ${(body.length / 1e6).toFixed(1)}MB, ${events.length} events (${summarizeReplay(events)})`)
    }
    return c.body(body, 200, { 'Content-Type': 'application/json' })
  }
  return c.json({ message: null })
})

conversations.post('/:id/streaming-message/:messageId/stop', async (c) => {
  const convId = c.req.param('id')
  const messageId = c.req.param('messageId')
  chatStreamControl.cancel(messageId)
  agentInteractionRegistry.cancelByStream(messageId, 'stream_stopped')
  const activeStream = streamingRegistry.get(convId)
  if (activeStream?.messageId === messageId) {
    await streamingRegistry.waitForMessage(messageId)
  } else if (streamBuffer.has(messageId)) {
    await streamBuffer.fail(messageId, '已停止生成')
  }
  return c.json({ ok: true })
})

export default conversations
