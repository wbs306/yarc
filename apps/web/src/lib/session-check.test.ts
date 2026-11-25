import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionCheck } from './session-check'

test('nearby navigation shares a successful server validation, not persistent storage', async () => {
  let time = 0
  let calls = 0
  const check = createSessionCheck(async () => { calls++; return true }, () => time)
  assert.equal(await check(), true)
  time = 10_000
  assert.equal(await check(), true)
  assert.equal(calls, 1)
  time = 30_000
  assert.equal(await check(), true)
  assert.equal(calls, 2)
  await check(true)
  assert.equal(calls, 3)
})

test('concurrent checks share one in-flight request', async () => {
  let resolve!: (valid: boolean) => void
  let calls = 0
  const check = createSessionCheck(() => { calls++; return new Promise(done => { resolve = done }) })
  const first = check()
  const second = check()
  resolve(true)
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(calls, 1)
})

test('failed and rejected validations are never cached as authenticated', async () => {
  let calls = 0
  const check = createSessionCheck(async () => {
    calls++
    if (calls === 1) throw new Error('offline')
    return false
  })
  assert.equal(await check(), false)
  assert.equal(await check(), false)
  assert.equal(calls, 2)
})
