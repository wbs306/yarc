import assert from 'node:assert/strict'
import test from 'node:test'
import { createPinia } from 'pinia'
import { usePaperStore } from './paper'

const json = (id: string) => new Response(JSON.stringify({ papers: [{ id }], total: 1 }), {
  headers: { 'Content-Type': 'application/json' },
})
const deferred = () => {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

test('concurrent library refreshes share the same request', async t => {
  const response = deferred()
  const fetch = t.mock.method(globalThis, 'fetch', () => response.promise)
  const store = usePaperStore(createPinia())
  const first = store.fetchPapers({ limit: 500 })
  const second = store.fetchPapers({ limit: 500 })
  assert.equal(fetch.mock.callCount(), 1)
  response.resolve(json('shared'))
  await Promise.all([first, second])
  assert.equal(store.papers[0]?.id, 'shared')
  assert.equal(store.loading, false)
})

test('a late response cannot overwrite the latest requested library view', async t => {
  const older = deferred()
  const newer = deferred()
  t.mock.method(globalThis, 'fetch', input => String(input).includes('category=old') ? older.promise : newer.promise)
  const store = usePaperStore(createPinia())
  const first = store.fetchPapers({ category: 'old' })
  const second = store.fetchPapers({ category: 'new' })
  newer.resolve(json('new'))
  await second
  older.resolve(json('old'))
  await first
  assert.equal(store.papers[0]?.id, 'new')
  assert.equal(store.loading, false)
})

test('returning to an in-flight view makes its shared response current again', async t => {
  const a = deferred()
  const b = deferred()
  const fetch = t.mock.method(globalThis, 'fetch', input => String(input).includes('category=a') ? a.promise : b.promise)
  const store = usePaperStore(createPinia())
  const first = store.fetchPapers({ category: 'a' })
  const second = store.fetchPapers({ category: 'b' })
  const third = store.fetchPapers({ category: 'a' })
  assert.equal(fetch.mock.callCount(), 2)
  b.resolve(json('b'))
  await second
  assert.equal(store.loading, true)
  a.resolve(json('a'))
  await Promise.all([first, third])
  assert.equal(store.papers[0]?.id, 'a')
  assert.equal(store.loading, false)
})

test('a failed library request is cleared so the next refresh can retry', async t => {
  let offline = true
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (offline) throw new Error('offline')
    return json('retried')
  })
  const store = usePaperStore(createPinia())
  await assert.rejects(store.fetchPapers({ limit: 500 }), /offline/)
  assert.equal(store.loading, false)
  offline = false
  await store.fetchPapers({ limit: 500 })
  assert.equal(store.papers[0]?.id, 'retried')
  assert.equal(fetch.mock.callCount(), 2)
})
