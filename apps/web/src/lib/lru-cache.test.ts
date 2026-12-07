import assert from 'node:assert/strict'
import test from 'node:test'
import { LruCache } from './lru-cache'

test('evicts the least recently used entry', () => {
  const cache = new LruCache<string, number>(2)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.get('a'), 1)
  assert.equal(cache.get('c'), 3)
  assert.equal(cache.size, 2)
})

test('deletes matching keys', () => {
  const cache = new LruCache<string, number>(5)
  for (const key of ['p/a', 'p/b', 'q/a']) cache.set(key, 1)
  cache.deleteWhere(key => key.startsWith('p/'))
  assert.equal(cache.size, 1)
  assert.equal(cache.get('q/a'), 1)
})
