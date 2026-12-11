import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createPinia } from 'pinia'
import { useChatStore } from './chat'
import { DESKTOP_NOTIFICATIONS_KEY } from '../lib/desktop-notifications'

class MockWebSocket {
  static instances: MockWebSocket[] = []

  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {}

  open() {
    this.onopen?.()
  }

  receive(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) })
  }
}

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
})

const setupBrowser = () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  })
  const events = new EventTarget() as EventTarget & {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    location: { pathname: string }
  }
  events.setTimeout = setTimeout
  events.clearTimeout = clearTimeout
  events.location = { pathname: '/' }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: events })
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { protocol: 'http:', host: 'localhost:3000' },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } })
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: MockWebSocket })
}

const setupDesktopNotifications = () => {
  setupBrowser()
  MockWebSocket.instances = []
  const state = { enabled: true, secure: true, focused: false, visibility: 'visible', permission: 'granted' }
  const shown: Array<{ title: string; body?: string; tag?: string }> = []
  class MockNotification {
    static get permission() { return state.permission }

    constructor(title: string, options: NotificationOptions) {
      shown.push({ title, body: options.body, tag: options.tag })
    }
  }
  Object.defineProperties(window, {
    isSecureContext: { get: () => state.secure },
    Notification: { value: MockNotification },
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { get visibilityState() { return state.visibility }, hasFocus: () => state.focused },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => key === DESKTOP_NOTIFICATIONS_KEY && state.enabled ? 'true' : null, setItem: () => {} },
  })
  return { state, shown }
}

const mockNotificationConversation = (t: TestContext, probe: () => object) => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/model-settings')) return json({ model: 'provider/a', modelSettings: { model: 'provider/a', reasoningEffort: 'off' } })
    if (url.endsWith('/messages')) return json({ messages: [] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) return json(probe())
    if (url.endsWith('/stop')) return json({ ok: true })
    throw new Error(`Unexpected API call: ${url}`)
  })
}

test('reference checks precede draft acceptance and sending, including cancellation, duplicate clicks and scope changes', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  mockNotificationConversation(t, () => ({ message: null }))
  const store = useChatStore(createPinia())
  await store.selectConversation('selected')
  let accepted = 0
  const options = { acceptDraft: () => { accepted++; return true } }
  let decide!: (allow: boolean) => void
  let checks = 0
  store.registerReferenceCheck(async () => {
    checks++
    return await new Promise<boolean>(resolve => { decide = resolve }) ? { currentResource: { type: 'file', projectId: 'b', path: 'notes.md' } } : false
  })
  const cancelled = store.sendMessage('@current', options)
  await store.sendMessage('@current', options)
  assert.equal(checks, 1)
  assert.equal(store.checkingReferences, true)
  decide(false)
  await cancelled
  const switched = store.sendMessage('@current', options)
  store.conversationScope = 'different'
  decide(true)
  await switched
  assert.equal(accepted, 0)
  assert.equal(MockWebSocket.instances.length, 0)
  assert.equal(store.checkingReferences, false)

  store.conversationScope = null
  const confirmed = store.sendMessage('@current', options)
  decide(true)
  await new Promise<void>(resolve => setImmediate(resolve))
  const socket = MockWebSocket.instances.at(-1)!
  socket.open()
  assert.deepEqual(JSON.parse(socket.sent[0]).context.currentResource, { type: 'file', projectId: 'b', path: 'notes.md' })
  assert.equal(accepted, 1)
  socket.receive({ type: 'done' })
  await confirmed
})

const questionRequest = (requestId: string, streamMessageId: string) => ({
  type: 'agent_interaction_request', requestId, streamMessageId, kind: 'questionnaire',
  conversationId: 'notification-conv', branchId: 'main', payload: {}, message: 'Private question',
  createdAt: '2026-01-01T00:00:00.000Z',
})

test('desktop notifications require opt-in, permission and a background page', async t => {
  const { state, shown } = setupDesktopNotifications()
  mockNotificationConversation(t, () => ({ message: null }))
  const store = useChatStore(createPinia())
  await store.selectConversation('notification-conv')

  const run = async (id: string, options: { question?: boolean; error?: string; stop?: boolean } = {}) => {
    const pending = store.sendMessage('Private prompt')
    await new Promise<void>(resolve => setImmediate(resolve))
    const socket = MockWebSocket.instances.at(-1)!
    assert.ok(socket)
    socket.open()
    assert.equal(JSON.parse(socket.sent[0]).type, 'chat')
    socket.receive({ type: 'stream_start', messageId: id, branchId: 'main' })
    socket.receive({ type: 'text', content: 'Private answer' })
    if (options.question) {
      const request = questionRequest('question-1', id)
      socket.receive(request)
      socket.receive(request)
      assert.equal(store.activeInteraction?.requestId, 'question-1')
      socket.receive({ type: 'agent_interaction_resolved', requestId: request.requestId })
    }
    if (options.stop) await store.stopStreaming()
    if (options.error) socket.receive({ type: 'error', message: options.error })
    socket.receive({ type: 'done' })
    socket.receive({ type: 'done' })
    await pending
  }

  state.enabled = false
  await run('opted-out')
  state.enabled = true
  state.permission = 'denied'
  await run('denied')
  state.permission = 'granted'
  state.secure = false
  await run('insecure')
  state.secure = true
  state.focused = true
  await run('foreground')
  state.focused = false
  await run('failed', { error: 'Model error' })
  await run('stopped', { stop: true, error: 'Request aborted' })
  assert.deepEqual(shown, [])

  // A visible browser window can still be unfocused when another app is active.
  await run('unfocused')
  state.visibility = 'hidden'
  state.focused = true
  await run('hidden', { question: true })
  assert.deepEqual(shown, [
    { title: 'YARC', body: 'AI 已回答完毕。', tag: 'yarc-answer-unfocused' },
    { title: 'YARC', body: 'AI 有问题等待你回答。', tag: 'yarc-question-question-1' },
    { title: 'YARC', body: 'AI 已回答完毕。', tag: 'yarc-answer-hidden' },
  ])
})

test('desktop notifications skip replayed requests and synthetic completion after a reconnect', async t => {
  const { shown } = setupDesktopNotifications()
  mockNotificationConversation(t, () => ({
    message: { id: 'reconnected', conversationId: 'notification-conv', branchId: 'main' },
    userMessage: { id: 'pending-user', role: 'user', content: 'Private prompt' },
    events: [
      { ...questionRequest('old-request', 'reconnected'), eventSequence: 1 },
      { type: 'text', content: 'Buffered answer', eventSequence: 2 },
    ],
  }))

  const attach = async () => {
    const store = useChatStore(createPinia())
    await store.selectConversation('notification-conv')
    assert.equal(store.activeInteraction?.requestId, 'old-request')
    const socket = MockWebSocket.instances.at(-1)!
    socket.open()
    return socket
  }
  const staleSocket = await attach()
  staleSocket.receive({ type: 'stream_start', messageId: 'reconnected' })
  staleSocket.receive({ type: 'done', eventSequence: 3 })
  assert.deepEqual(shown, [])

  const liveSocket = await attach()
  liveSocket.receive({ type: 'stream_start', messageId: 'reconnected', branchId: 'main' })
  liveSocket.receive({ ...questionRequest('live-request', 'reconnected'), eventSequence: 3 })
  liveSocket.receive({ type: 'done', eventSequence: 4 })
  assert.deepEqual(shown.map(item => item.tag), ['yarc-question-live-request', 'yarc-answer-reconnected'])
})

test('reconnect hydrates buffered text immediately and subscribes after the replay cursor', async t => {
  setupBrowser()
  MockWebSocket.instances = []

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input)
    if (url === '/api/conversations/conversation-a/messages') return json({ messages: [] })
    if (url === '/api/conversations/conversation-a/context-usage') return json({ contextUsage: null })
    if (url === '/api/agent-interactions/runtime/conversation-a?branchId=main') {
      return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    }
    if (url === '/api/conversations/conversation-a/streaming-message') {
      return json({
        message: {
          id: 'stream-a',
          conversationId: 'conversation-a',
          branchId: 'main',
          role: 'assistant',
          content: '',
          toolCalls: null,
          metadata: { pending: true },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        events: [
          { type: 'assistant_message_start', messageId: 'stream-a', runGroupId: 'run-a', eventSequence: 1 },
          { type: 'text', content: '12', assistantMessageId: 'stream-a', eventSequence: 2 },
          { type: 'text', content: '345', assistantMessageId: 'stream-a', eventSequence: 3 },
        ],
      })
    }
    throw new Error(`Unexpected API call: ${url}`)
  })

  const store = useChatStore(createPinia())
  await store.selectConversation('conversation-a')

  const assistant = store.messages.find(message => message.id === 'stream-a')
  assert.equal(assistant?.content, '12345')
  assert.equal(store.streamingContent, '12345')
  assert.equal(store.isStreaming, true)

  const socket = MockWebSocket.instances[0]
  assert.ok(socket)
  socket.open()
  assert.deepEqual(JSON.parse(socket.sent[0]), {
    type: 'attach',
    messageId: 'stream-a',
    afterSequence: 3,
  })
})

test('reconnect keeps tool execution on the assistant entry mapped before the tool ran', async t => {
  setupBrowser()
  MockWebSocket.instances = []

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input)
    if (url === '/api/conversations/conversation-a/messages') return json({ messages: [] })
    if (url === '/api/conversations/conversation-a/context-usage') return json({ contextUsage: null })
    if (url === '/api/agent-interactions/runtime/conversation-a?branchId=main') {
      return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    }
    if (url === '/api/conversations/conversation-a/streaming-message') {
      return json({
        message: {
          id: 'stream-a',
          conversationId: 'conversation-a',
          branchId: 'main',
          role: 'assistant',
          content: '',
          toolCalls: null,
          metadata: { pending: true },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        events: [
          { type: 'assistant_message_start', messageId: 'stream-a', runGroupId: 'run-a', eventSequence: 1 },
          { type: 'tool_call_delta', toolCallId: 'call-1', toolName: 'bash', inputDelta: '{"command":"ls"}', assistantMessageId: 'stream-a', eventSequence: 2 },
          { type: 'pi_assistant_entry', conversationId: 'conversation-a', messageId: 'stream-a', entryId: 'entry-a', sessionFile: 'session.jsonl', eventSequence: 3 },
          { type: 'tool_call', toolCallId: 'call-1', toolName: 'bash', input: '{"command":"ls"}', assistantMessageId: 'stream-a', eventSequence: 4 },
        ],
      })
    }
    throw new Error(`Unexpected API call: ${url}`)
  })

  const store = useChatStore(createPinia())
  await store.selectConversation('conversation-a')

  const socket = MockWebSocket.instances[0]
  assert.ok(socket)
  socket.open()
  socket.onmessage?.({ data: JSON.stringify({ type: 'tool_result', toolCallId: 'call-1', result: 'ok', assistantMessageId: 'stream-a', eventSequence: 5 }) })

  const assistants = store.messages.filter(message => message.role === 'assistant')
  assert.deepEqual(assistants.map(message => message.id), ['entry-a'])
  const toolCalls = assistants[0]?.toolCalls || []
  assert.equal(toolCalls.length, 1)
  assert.equal(toolCalls[0].result, 'ok')
  assert.equal(toolCalls[0].inputText, undefined)
  assert.equal(assistants[0]?.metadata.segments?.filter(segment => segment.type === 'tool').length, 1)
})

test('reconnect replay skips old notifications but live notifications still show', async t => {
  setupBrowser()
  MockWebSocket.instances = []

  const notification = (requestId: string, sequence: number) => ({
    type: 'agent_interaction_request', requestId, kind: 'notification', title: 'Agent 通知', message: requestId,
    payload: { message: requestId, notifyType: 'info' }, conversationId: 'conversation-a', branchId: 'main',
    streamMessageId: 'stream-a', createdAt: '2026-01-01T00:00:00.000Z', assistantMessageId: 'stream-a', eventSequence: sequence,
  })

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input)
    if (url === '/api/conversations/conversation-a/messages') return json({ messages: [] })
    if (url === '/api/conversations/conversation-a/context-usage') return json({ contextUsage: null })
    if (url === '/api/agent-interactions/runtime/conversation-a?branchId=main') {
      return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    }
    if (url === '/api/conversations/conversation-a/streaming-message') {
      return json({
        message: {
          id: 'stream-a', conversationId: 'conversation-a', branchId: 'main', role: 'assistant',
          content: '', toolCalls: null, metadata: { pending: true }, createdAt: '2026-01-01T00:00:00.000Z',
        },
        events: [
          { type: 'assistant_message_start', messageId: 'stream-a', runGroupId: 'run-a', eventSequence: 1 },
          notification('old-compaction-1', 2),
          notification('old-compaction-2', 3),
        ],
      })
    }
    throw new Error(`Unexpected API call: ${url}`)
  })

  const store = useChatStore(createPinia())
  await store.selectConversation('conversation-a')
  assert.deepEqual(store.notificationInteractions.map(item => item.requestId), [])

  const socket = MockWebSocket.instances[0]
  assert.ok(socket)
  socket.open()
  socket.onmessage?.({ data: JSON.stringify(notification('live-notice', 4)) })
  assert.deepEqual(store.notificationInteractions.map(item => item.requestId), ['live-notice'])
  store.dismissInteraction('live-notice')
})

test('switching conversations restores their model and reasoning preferences across reloads', async t => {
  setupBrowser()
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
  })
  const server = new Map<string, { model: string; reasoningEffort: string }>([
    ['a', { model: 'provider/a', reasoningEffort: 'medium' }],
    ['b', { model: 'provider/b', reasoningEffort: 'medium' }],
  ])
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    const settingsMatch = url.match(/\/conversations\/([^/]+)\/model-settings$/)
    if (settingsMatch) {
      const id = settingsMatch[1]
      if (init?.method === 'PUT') server.set(id, JSON.parse(String(init.body)))
      const settings = server.get(id)!
      return json({ model: settings.model, modelSettings: settings })
    }
    if (url.endsWith('/messages')) return json({ messages: [] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'idle', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) return json({ message: null })
    throw new Error(`Unexpected API call: ${url}`)
  })
  const conversations = [
    { id: 'a', paperId: null, projectId: null, title: 'A', model: 'provider/a', createdAt: '', updatedAt: '' },
    { id: 'b', paperId: null, projectId: null, title: 'B', model: 'provider/b', createdAt: '', updatedAt: '' },
  ]
  const store = useChatStore(createPinia())
  store.conversations = conversations
  await store.selectConversation('a')
  assert.equal(store.currentModel, 'provider/a')
  assert.equal(store.reasoningEffort, 'medium')
  store.setReasoningEffort('high')
  await store.selectConversation('b')
  assert.equal(store.currentModel, 'provider/b')
  store.setReasoningEffort('off')
  await store.selectConversation('a')
  assert.equal(store.currentModel, 'provider/a')
  assert.equal(store.reasoningEffort, 'high')
  // A fresh browser has no local storage but reads the saved server settings.
  storage.clear()
  const reloaded = useChatStore(createPinia())
  reloaded.conversations = conversations.map(c => ({ ...c, modelSettings: null }))
  await reloaded.selectConversation('b')
  assert.equal(reloaded.currentModel, 'provider/b')
  assert.equal(reloaded.reasoningEffort, 'off')
  await reloaded.selectConversation('a')
  assert.equal(reloaded.reasoningEffort, 'high')
  assert.equal(storage.has('yarc-conversation-model-prefs'), false)
})

test('a model-settings load failure prevents sending with another conversation’s settings', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/model-settings')) return new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 })
    if (url.endsWith('/messages')) return json({ messages: [] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'idle', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) return json({ message: null })
    throw new Error(`Unexpected API call: ${url}`)
  })
  const store = useChatStore(createPinia())
  store.conversations = [{ id: 'a', paperId: null, projectId: null, title: 'A', model: 'provider/a', createdAt: '', updatedAt: '' }]
  await store.selectConversation('a')
  await store.sendMessage('hello')
  assert.match(store.chatError, /加载模型设置失败/)
  assert.equal(MockWebSocket.instances.length, 0)
})

test('reconnect after context_compact does not append the abandoned pre-compact turn below the summary', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/model-settings')) return json({ model: null, modelSettings: null })
    if (url.endsWith('/messages')) return json({ messages: [
      { id: 'prefix', role: 'user', content: 'Earlier question' },
      { id: 'summary', role: 'system', isBranchSummary: true, branchSummary: 'Handoff' },
      { id: 'after-entry', role: 'assistant', content: 'After compact' },
    ] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) return json({
      message: { id: 'run-root', branchId: 'main', role: 'assistant' },
      userMessage: { id: 'old-user', role: 'user', content: 'Summarize then continue', metadata: {} },
      excludedMessageIds: ['old-user', 'run-root', 'old-tool-turn'],
      events: [
        { type: 'pi_user_entry', messageId: 'old-user', entryId: 'off-path-user', eventSequence: 1 },
        { type: 'assistant_message_start', messageId: 'run-root', eventSequence: 2 },
        { type: 'text', content: 'Before compact', assistantMessageId: 'run-root', eventSequence: 3 },
        { type: 'pi_assistant_entry', messageId: 'run-root', entryId: 'off-path-assistant', eventSequence: 4 },
        { type: 'assistant_message_start', messageId: 'old-tool-turn', eventSequence: 5 },
        { type: 'tool_call', toolCallId: 'compact', toolName: 'context_compact', input: '{}', assistantMessageId: 'old-tool-turn', eventSequence: 6 },
        { type: 'pi_assistant_entry', messageId: 'old-tool-turn', entryId: 'off-path-tool', eventSequence: 7 },
        { type: 'assistant_message_start', messageId: 'after-temp', eventSequence: 8 },
        { type: 'text', content: 'After compact', assistantMessageId: 'after-temp', eventSequence: 9 },
        { type: 'pi_assistant_entry', messageId: 'after-temp', entryId: 'after-entry', eventSequence: 10 },
        { type: 'assistant_message_start', messageId: 'live-tail', eventSequence: 11 },
        { type: 'text', content: 'Continuing', assistantMessageId: 'live-tail', eventSequence: 12 },
        { type: 'tool_result', toolCallId: 'compact', result: 'already compacted', assistantMessageId: 'old-tool-turn', eventSequence: 13 },
      ],
    })
    throw new Error(`Unexpected API call: ${url}`)
  })

  const store = useChatStore(createPinia())
  await store.selectConversation('compacted')
  assert.deepEqual(store.messages.map(message => message.id), ['prefix', 'summary', 'after-entry', 'live-tail'])
  assert.equal(store.messages[2].content, 'After compact')
  assert.equal(store.messages[3].content, 'Continuing')
  const socket = MockWebSocket.instances[0]
  socket.open()
  assert.equal(JSON.parse(socket.sent[0]).afterSequence, 13)
  socket.onmessage?.({ data: JSON.stringify({ type: 'tool_result', toolCallId: 'compact', result: 'late old result', assistantMessageId: 'old-tool-turn', eventSequence: 14 }) })
  socket.onmessage?.({ data: JSON.stringify({ type: 'text', content: ' live', assistantMessageId: 'live-tail', eventSequence: 15 }) })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(store.messages.at(-1)?.content, 'Continuing live')
  assert.deepEqual(store.messages.map(message => message.id), ['prefix', 'summary', 'after-entry', 'live-tail'])
})

test('conversation history renders before slow model settings without attaching the stream early', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  let resolveSettings!: (response: Response) => void
  const settings = new Promise<Response>(resolve => { resolveSettings = resolve })
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/model-settings')) return settings
    if (url.endsWith('/messages')) return json({ messages: [{ id: 'history', role: 'user', content: 'History is ready' }] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'idle', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) return json({ message: null })
    throw new Error(`Unexpected API call: ${url}`)
  })
  const store = useChatStore(createPinia())
  const selected = store.selectConversation('slow-settings')
  try {
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(store.messages[0]?.content, 'History is ready')
    assert.equal(calls.some(url => url.endsWith('/streaming-message')), false)
  } finally {
    resolveSettings(json({ model: 'provider/a', modelSettings: { model: 'provider/a', reasoningEffort: 'high' } }))
    await selected
  }
  assert.equal(store.currentModel, 'provider/a')
  assert.equal(store.reasoningEffort, 'high')
  assert.equal(calls.some(url => url.endsWith('/streaming-message')), true)
})

// ── Replaying a long buffered run ────────────────────────────────────────────

const longRunEvents = (assistants: number, deltasPerTool: number) => {
  const events: any[] = []
  let sequence = 0
  const push = (event: object) => events.push({ ...event, eventSequence: ++sequence })
  for (let turn = 0; turn < assistants; turn++) {
    const id = turn === 0 ? 'stream-long' : `continuation-${turn}`
    const fields = { conversationId: 'busy', branchId: 'main', assistantMessageId: id, runGroupId: 'run-long' }
    push({ type: 'assistant_message_start', messageId: id, runGroupId: 'run-long', conversationId: 'busy', branchId: 'main' })
    push({ type: 'thinking', content: `plan ${turn}`, ...fields })
    for (let chunk = 0; chunk < deltasPerTool; chunk++) {
      push({ type: 'tool_call_delta', toolCallId: `call-${turn}`, toolName: 'write', inputDelta: `p${chunk}`, ...fields })
    }
    push({ type: 'pi_assistant_entry', conversationId: 'busy', messageId: id, entryId: `entry-${turn}`, sessionFile: 'session.jsonl' })
    push({ type: 'tool_call', toolCallId: `call-${turn}`, toolName: 'write', input: JSON.stringify({ path: `file-${turn}.md` }), ...fields })
    push({ type: 'tool_result', toolCallId: `call-${turn}`, result: `saved ${turn}`, ...fields })
  }
  return events
}

const mockLongRunConversation = (t: TestContext, events: any[]) => {
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/model-settings')) return json({ model: 'provider/a', modelSettings: { model: 'provider/a', reasoningEffort: 'off' } })
    if (url === '/api/conversations/busy/messages') return json({ messages: [
      { id: 'history-user', role: 'user', content: 'Earlier question' },
      { id: 'history-assistant', role: 'assistant', content: 'Earlier answer' },
    ] })
    if (url === '/api/conversations/other/messages') return json({ messages: [{ id: 'other-history', role: 'user', content: 'Other conversation' }] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    if (url === '/api/conversations/busy/streaming-message') return json({
      message: { id: 'stream-long', conversationId: 'busy', branchId: 'main', role: 'assistant', content: '', toolCalls: null, metadata: { pending: true }, createdAt: '2026-01-01T00:00:00.000Z' },
      events,
    })
    if (url === '/api/conversations/other/streaming-message') return json({ message: null })
    throw new Error(`Unexpected API call: ${url}`)
  })
}

// Make every clock check exceed the slice budget and count the yields.
const forceReplaySlices = (t: TestContext, onYield?: (count: number) => void) => {
  let clock = 0
  let yields = 0
  t.mock.method(performance, 'now', () => { clock += 30; return clock })
  Object.defineProperty(globalThis, 'scheduler', {
    configurable: true,
    value: { yield: () => new Promise<void>(resolve => { yields++; onYield?.(yields); setImmediate(resolve) }) },
  })
  t.after(() => { delete (globalThis as { scheduler?: unknown }).scheduler })
  return () => yields
}

const displayState = (messages: readonly any[]) => messages.map(({ createdAt: _createdAt, ...message }) => JSON.parse(JSON.stringify(message)))

test('a long multi-assistant replay is applied in slices and matches a single pass', async t => {
  const events = longRunEvents(30, 40)
  const lastSequence = events.at(-1).eventSequence

  setupBrowser()
  MockWebSocket.instances = []
  mockLongRunConversation(t, events)
  const singlePass = useChatStore(createPinia())
  await singlePass.selectConversation('busy')

  const assistants = singlePass.messages.filter(message => message.role === 'assistant')
  assert.deepEqual(singlePass.messages.map(message => message.id), [
    'history-user', 'history-assistant', ...Array.from({ length: 30 }, (_, turn) => `entry-${turn}`),
  ])
  for (const [turn, assistant] of assistants.slice(1).entries()) {
    // The streamed argument text is replaced by the complete input.
    assert.deepEqual(assistant.toolCalls, [{ id: `call-${turn}`, name: 'write', input: { path: `file-${turn}.md` }, result: `saved ${turn}` }])
    assert.deepEqual(assistant.metadata.segments, [{ type: 'thinking', text: `plan ${turn}` }, { type: 'tool', toolCallId: `call-${turn}` }])
    assert.equal(assistant.metadata.pending, false)
  }
  assert.equal(singlePass.isStreaming, true)
  MockWebSocket.instances[0].open()
  assert.equal(JSON.parse(MockWebSocket.instances[0].sent[0]).afterSequence, lastSequence)

  MockWebSocket.instances = []
  const yields = forceReplaySlices(t)
  const sliced = useChatStore(createPinia())
  await sliced.selectConversation('busy')

  assert.ok(yields() > 10, `expected the replay to yield repeatedly, got ${yields()}`)
  assert.deepEqual(displayState(sliced.messages), displayState(singlePass.messages))
  assert.equal(sliced.isStreaming, true)
  assert.equal(MockWebSocket.instances.length, 1)
  MockWebSocket.instances[0].open()
  assert.deepEqual(JSON.parse(MockWebSocket.instances[0].sent[0]), { type: 'attach', messageId: 'stream-long', afterSequence: lastSequence })
})

test('switching conversations in the middle of a long replay abandons it cleanly', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  mockLongRunConversation(t, longRunEvents(30, 40))
  const store = useChatStore(createPinia())
  let switched: Promise<void> | undefined
  const yields = forceReplaySlices(t, count => {
    if (count === 3) switched = store.selectConversation('other')
  })

  await store.selectConversation('busy')
  await switched

  assert.ok(switched, 'the switch must have happened during the replay')
  assert.ok(yields() >= 3)
  assert.equal(store.currentConvId, 'other')
  assert.deepEqual(store.messages.map(message => message.id), ['other-history'])
  assert.equal(store.isStreaming, false)
  assert.equal(store.streamingContent, '')
  // The abandoned replay neither opened a socket nor scheduled a retry.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(MockWebSocket.instances.length, 0)

  // Returning to the busy conversation replays the run from the beginning.
  await store.selectConversation('busy')
  assert.equal(store.messages.filter(message => message.role === 'assistant').length, 31)
  assert.equal(store.isStreaming, true)
  assert.equal(MockWebSocket.instances.length, 1)
})

test('argument deltas emptied by the server still place the tool card before later text', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  const fields = { conversationId: 'busy', branchId: 'main', assistantMessageId: 'stream-long', runGroupId: 'run-long' }
  mockLongRunConversation(t, [
    { type: 'assistant_message_start', messageId: 'stream-long', runGroupId: 'run-long', conversationId: 'busy', branchId: 'main', eventSequence: 1 },
    { type: 'tool_call_delta', toolCallId: 'call-1', toolName: 'write', inputDelta: '', ...fields, eventSequence: 9 },
    { type: 'text', content: 'Saved the file.', ...fields, eventSequence: 10 },
    { type: 'tool_call', toolCallId: 'call-1', toolName: 'write', input: '{"path":"a.md"}', ...fields, eventSequence: 11 },
  ])
  const store = useChatStore(createPinia())
  await store.selectConversation('busy')

  const assistant = store.messages.at(-1)!
  assert.deepEqual(assistant.metadata.segments, [{ type: 'tool', toolCallId: 'call-1' }, { type: 'text', text: 'Saved the file.' }])
  assert.deepEqual(assistant.toolCalls, [{ id: 'call-1', name: 'write', input: { path: 'a.md' } }])
})

test('a failed stop request in the middle of a long replay releases the stream and reconnects', async t => {
  setupBrowser()
  MockWebSocket.instances = []
  const events = longRunEvents(30, 40)
  let probes = 0
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/model-settings')) return json({ model: 'provider/a', modelSettings: { model: 'provider/a', reasoningEffort: 'off' } })
    if (url.endsWith('/messages')) return json({ messages: [] })
    if (url.endsWith('/context-usage')) return json({ contextUsage: null })
    if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { commands: [], state: 'running', surfaces: [], uiEvents: [] } })
    if (url.endsWith('/streaming-message')) {
      probes++
      return json({
        message: { id: 'stream-long', conversationId: 'busy', branchId: 'main', role: 'assistant', content: '', toolCalls: null, metadata: { pending: true }, createdAt: '2026-01-01T00:00:00.000Z' },
        events,
      })
    }
    if (url.endsWith('/stop')) return new Response(JSON.stringify({ error: { message: 'stop failed' } }), { status: 500 })
    throw new Error(`Unexpected API call: ${url}`)
  })
  const store = useChatStore(createPinia())
  let stopped: Promise<void> | undefined
  const yields = forceReplaySlices(t, count => {
    if (count === 3) stopped = store.stopStreaming()
  })

  await store.selectConversation('busy')
  await stopped

  // The interrupted replay opened no socket and no longer blocks the composer.
  assert.equal(store.isStreaming, false)
  assert.equal(store.chatError, 'stop failed')
  assert.equal(MockWebSocket.instances.length, 0)
  assert.equal(probes, 1)
  const yieldsBeforeReconnect = yields()

  // Like a closed socket, it reconnects once and replays the run completely.
  await new Promise(resolve => setTimeout(resolve, 1700))
  assert.equal(probes, 2)
  assert.ok(yields() > yieldsBeforeReconnect)
  assert.equal(store.isStreaming, true)
  assert.equal(MockWebSocket.instances.length, 1)
  assert.deepEqual(store.messages.map(message => message.id), Array.from({ length: 30 }, (_, turn) => `entry-${turn}`))
})
