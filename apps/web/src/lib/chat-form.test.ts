import assert from 'node:assert/strict'
import test from 'node:test'
import { chatContextFor, effectiveChatForm, parseChatForm } from './chat-form'

test('stored chat forms fall back on unknown values', () => {
  assert.equal(parseChatForm('floating', 'docked'), 'floating')
  assert.equal(parseChatForm('left', 'docked'), 'left')
  assert.equal(parseChatForm(null, 'floating'), 'floating')
  assert.equal(parseChatForm('sideways', 'docked'), 'docked')
})

test('the left dock is opt-in', () => {
  assert.equal(effectiveChatForm('left', false), 'docked')
  assert.equal(effectiveChatForm('left', true), 'left')
  assert.equal(effectiveChatForm('floating', false), 'floating')
})

test('writing context = prose file in the file view', () => {
  assert.equal(chatContextFor({ fileViewVisible: true, proseFile: true }), 'writing')
  assert.equal(chatContextFor({ fileViewVisible: true, proseFile: false }), 'default')
  assert.equal(chatContextFor({ fileViewVisible: false, proseFile: true }), 'default')
})
