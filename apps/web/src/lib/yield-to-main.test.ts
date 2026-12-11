import assert from 'node:assert/strict'
import test from 'node:test'
import { yieldToMain } from './yield-to-main'

test('yieldToMain resolves in a later task, after pending microtasks', async () => {
  const order: string[] = []
  const yielded = yieldToMain().then(() => { order.push('yielded') })
  await Promise.resolve().then(() => { order.push('microtask') })
  assert.deepEqual(order, ['microtask'])
  await yielded
  assert.deepEqual(order, ['microtask', 'yielded'])
})

test('yieldToMain uses scheduler.yield when the browser provides it', async (t) => {
  let calls = 0
  Object.defineProperty(globalThis, 'scheduler', {
    configurable: true,
    value: { yield: () => { calls++; return Promise.resolve() } },
  })
  t.after(() => { delete (globalThis as { scheduler?: unknown }).scheduler })
  await yieldToMain()
  assert.equal(calls, 1)
})
