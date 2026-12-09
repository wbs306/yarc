import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPinia } from 'pinia'
import { useChatStore } from './chat'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})
const deferredResponse = () => {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}
const setupBrowser = (preferences: Record<string, string>) => {
  const storage = new Map([
    ['yarc-current-conversations', JSON.stringify(preferences)],
  ])
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
  })
}
const conversation = (id: string, projectId: string | null = null) => ({
  id, projectId, paperId: null, title: id, model: null, createdAt: '', updatedAt: '',
})
const history = (id: string, extra: Record<string, unknown> = {}) => ({ messages: [{ id, role: 'user', content: id, ...extra }], thinkingLevel: null })
const auxiliaryResponse = (url: string): Response => {
  if (url.endsWith('/model-settings')) return json({ model: null, modelSettings: null })
  if (url.endsWith('/context-usage')) return json({ contextUsage: null })
  if (url.includes('/agent-interactions/runtime/')) return json({ runtime: { state: 'idle', commands: [], surfaces: [], uiEvents: [] } })
  if (url.endsWith('/streaming-message')) return json({ message: null })
  throw new Error(`Unexpected request: ${url}`)
}

test('refresh preloads saved history alongside the list but displays it only after scope validation', async t => {
  setupBrowser({ 'project-a': 'saved' })
  const list = deferredResponse()
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    calls.push(url)
    if (url === '/api/conversations?projectId=project-a') return list.promise
    if (url.endsWith('/saved/messages')) return json(history('saved-history'))
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  const loading = store.setConversationScope('project-a')
  try {
    await setImmediate()
    assert.ok(calls.some(url => url.endsWith('/saved/messages')))
    assert.deepEqual(store.messages, [])
    assert.equal(store.currentConvId, null)
  } finally {
    list.resolve(json({ conversations: [conversation('saved', 'project-a')] }))
    await loading
  }
  assert.equal(store.currentConvId, 'saved')
  assert.equal(store.currentBranchId, 'main')
  assert.equal(store.messages[0]?.id, 'saved-history')
  assert.equal(calls.filter(url => url.endsWith('/saved/messages')).length, 1)
})

test('late preloads for a removed preferred conversation never replace the selected conversation', async t => {
  setupBrowser({ __global__: 'removed' })
  const oldHistory = deferredResponse()
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url === '/api/conversations?projectId=') return json({ conversations: [conversation('valid')] })
    if (url.endsWith('/removed/messages')) return oldHistory.promise
    if (url.endsWith('/valid/messages')) return json(history('valid-history'))
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  try {
    await store.setConversationScope(null)
    assert.equal(store.currentConvId, 'valid')
  } finally {
    oldHistory.resolve(json(history('removed-history')))
    await setImmediate()
  }
  assert.deepEqual(store.messages.map(message => message.id), ['valid-history'])
})

test('rapid workspace switching ignores late list and history preloads from the previous scope', async t => {
  setupBrowser({ 'project-a': 'a', 'project-b': 'b' })
  const oldList = deferredResponse()
  const oldHistory = deferredResponse()
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url === '/api/conversations?projectId=project-a') return oldList.promise
    if (url === '/api/conversations?projectId=project-b') return json({ conversations: [conversation('b', 'project-b')] })
    if (url.endsWith('/a/messages')) return oldHistory.promise
    if (url.endsWith('/b/messages')) return json(history('b-history'))
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  const first = store.setConversationScope('project-a')
  try {
    await store.setConversationScope('project-b')
    assert.equal(store.currentConvId, 'b')
  } finally {
    oldList.resolve(json({ conversations: [conversation('a', 'project-a')] }))
    oldHistory.resolve(json(history('a-history')))
    await first
    await setImmediate()
  }
  assert.equal(store.conversationScope, 'project-b')
  assert.deepEqual(store.messages.map(message => message.id), ['b-history'])
})

test('reselecting the active conversation keeps its latest cached stream instead of replacing it with a preload', async t => {
  setupBrowser({})
  let historyRequests = 0
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/messages')) {
      historyRequests++
      return json(history('original'))
    }
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  await store.selectConversation('active')
  const cached = store.branchCache.get('main')!
  cached[0].content = 'latest live content'
  await store.selectConversation('active')
  assert.equal(historyRequests, 1)
  assert.equal(store.messages[0]?.content, 'latest live content')
})

test('a failed speculative history request is retried once', async t => {
  setupBrowser({ __global__: 'saved' })
  let historyRequests = 0
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url === '/api/conversations?projectId=') return json({ conversations: [conversation('saved')] })
    if (url.endsWith('/messages')) {
      if (++historyRequests === 1) throw new Error('temporary failure')
      return json(history('retried'))
    }
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  await store.setConversationScope(null)
  assert.equal(historyRequests, 2)
  assert.equal(store.messages[0]?.id, 'retried')
})

test('the path thinking level is applied when the conversation has no saved model settings', async t => {
  setupBrowser({})
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.endsWith('/messages')) return json({ ...history('turn'), thinkingLevel: 'high' })
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  await store.selectConversation('levels')
  assert.equal(store.reasoningEffort, 'high')
})

test('switching a variant shows the server-selected path and exposes variants on user turns', async t => {
  setupBrowser({})
  const requests: Array<{ url: string; method: string; body?: string }> = []
  const variants = { index: 0, total: 2, entryIds: ['u1', 'u1b'] }
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    requests.push({ url, method: init?.method || 'GET', body: init?.body ? String(init.body) : undefined })
    if (url.endsWith('/tree/messages')) return json(history('u1', { variants }))
    if (url.endsWith('/tree/selection')) {
      return json({ messages: [{ id: 'u1b', role: 'user', content: 'edited', variants: { ...variants, index: 1 } }, { id: 'a1b', role: 'assistant', content: 'reply' }], thinkingLevel: null })
    }
    return auxiliaryResponse(url)
  })
  const store = useChatStore(createPinia())
  await store.selectConversation('tree')
  assert.deepEqual(store.messages[0]?.metadata.variants, variants)
  await store.selectVariant('u1b')
  const selection = requests.find(request => request.url.endsWith('/tree/selection'))
  assert.equal(selection?.method, 'PUT')
  assert.deepEqual(JSON.parse(selection!.body!), { entryId: 'u1b' })
  assert.deepEqual(store.messages.map(message => message.id), ['u1b', 'a1b'])
  assert.equal(store.messages[0]?.metadata.variants.index, 1)
})
