import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { StreamBuffer, summarizeReplay } from '../lib/stream-buffer.js'

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('StreamBuffer terminal ordering', () => {
  it('does not replay or publish done until complete persistence finishes', async () => {
    const persist = deferred()
    let persisted = false
    const buffer = new StreamBuffer({
      flushFn: async (_conversationId, _messageId, _events, finalData) => {
        if (finalData.status === 'streaming') return
        await persist.promise
        persisted = true
      },
      flushIntervalMs: 60_000,
    })
    const received: any[] = []

    await buffer.start('message-1', 'conversation-1', 'main')
    buffer.subscribe('message-1', event => { received.push(event) })
    buffer.append('message-1', { type: 'text', content: 'hello' })
    buffer.append('message-1', { type: 'done' })

    assert.equal(buffer.getEvents('message-1').some((event: any) => event.type === 'done'), false)
    const completing = buffer.complete('message-1')
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(persisted, false)
    assert.equal(received.some(event => event.type === 'done'), false)
    assert.equal(buffer.has('message-1'), true)

    persist.resolve()
    await completing

    assert.equal(persisted, true)
    assert.equal(received.filter(event => event.type === 'done').length, 1)
    assert.equal(buffer.has('message-1'), false)
  })

  it('publishes failed done only after the failed snapshot is persisted', async () => {
    const persist = deferred()
    const buffer = new StreamBuffer({
      flushFn: async (_conversationId, _messageId, _events, finalData) => {
        if (finalData.status !== 'streaming') await persist.promise
      },
      flushIntervalMs: 60_000,
    })
    const received: any[] = []

    await buffer.start('message-2', 'conversation-1', 'main')
    buffer.subscribe('message-2', event => { received.push(event) })
    const failing = buffer.fail('message-2', 'provider failed')
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(received.some(event => event.type === 'error'), true)
    assert.equal(received.some(event => event.type === 'done'), false)

    persist.resolve()
    await failing

    assert.equal(received.filter(event => event.type === 'done').length, 1)
    assert.equal(buffer.has('message-2'), false)
  })

  it('preserves thinking, text, and tool boundaries for replay', async () => {
    const buffer = new StreamBuffer({
      flushFn: async () => {},
      flushIntervalMs: 60_000,
    })

    await buffer.start('message-3', 'conversation-1', 'main')
    buffer.append('message-3', { type: 'thinking', content: 'reason-1' })
    buffer.append('message-3', { type: 'text', content: 'answer-1' })
    buffer.append('message-3', { type: 'tool_call', toolCallId: 'tool-1', toolName: 'read', input: '{}' })
    buffer.append('message-3', { type: 'thinking', content: 'reason-2' })
    buffer.append('message-3', { type: 'text', content: 'answer-2' })

    const replay = buffer.getEvents('message-3')
    assert.deepEqual(
      replay.map((event: any) => event.type),
      ['thinking', 'text', 'tool_call', 'thinking', 'text']
    )
    assert.deepEqual(replay.map((event: any) => event.eventSequence), [1, 2, 3, 4, 5])
    assert.deepEqual(buffer.getEvents('message-3', 3).map((event: any) => event.eventSequence), [4, 5])
    assert.deepEqual(
      buffer.get('message-3')?.segments.map(segment => segment.type),
      ['thinking', 'text', 'tool', 'thinking', 'text']
    )

    await buffer.complete('message-3')
  })

  it('coalesces adjacent deltas for replay while live subscribers get every delta', async () => {
    const buffer = new StreamBuffer({
      flushFn: async () => {},
      flushIntervalMs: 60_000,
    })
    const live: any[] = []

    await buffer.start('message-6', 'conversation-1', 'main')
    buffer.subscribe('message-6', event => { live.push(event) })
    buffer.append('message-6', { type: 'thinking', content: 'ab', assistantMessageId: 'a-1' })
    buffer.append('message-6', { type: 'thinking', content: 'cd', assistantMessageId: 'a-1' })
    buffer.append('message-6', { type: 'thinking', content: 'ef', assistantMessageId: 'a-1' })
    buffer.append('message-6', { type: 'tool_call', toolCallId: 'tool-1', toolName: 'read', input: '{}', assistantMessageId: 'a-1' })
    buffer.append('message-6', { type: 'text', content: 'x', assistantMessageId: 'a-1' })
    buffer.append('message-6', { type: 'text', content: 'y', assistantMessageId: 'a-2' })
    buffer.append('message-6', { type: 'text', content: 'z', assistantMessageId: 'a-2' })

    // Live delivery is unchanged: one event per delta with its own sequence.
    assert.deepEqual(live.map(event => event.eventSequence), [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(live.slice(0, 3).map(event => event.content), ['ab', 'cd', 'ef'])

    const replay = buffer.getEvents('message-6') as any[]
    assert.deepEqual(replay.map(event => [event.type, event.content, event.eventSequence]), [
      ['thinking', 'abcdef', 3],
      ['tool_call', undefined, 4],
      ['text', 'x', 5],
      ['text', 'yz', 7],
    ])

    // A cursor inside a merged range replays only the unseen suffix.
    const resumed = buffer.getEvents('message-6', 1) as any[]
    assert.deepEqual(resumed.map(event => [event.type, event.content, event.eventSequence]), [
      ['thinking', 'cdef', 3],
      ['tool_call', undefined, 4],
      ['text', 'x', 5],
      ['text', 'yz', 7],
    ])
    assert.deepEqual((buffer.getEvents('message-6', 6) as any[]).map(event => [event.content, event.eventSequence]), [['z', 7]])
    assert.deepEqual(buffer.getEvents('message-6', 7), [])

    // Merging must not mutate events already handed to live subscribers.
    assert.equal(live[0].content, 'ab')
    await buffer.complete('message-6')
  })

  it('persists the streaming journal only when recovery state changes', async () => {
    const writes: Array<{ events: unknown[] }> = []
    const buffer = new StreamBuffer({
      flushFn: async (_conversationId, _messageId, events, finalData) => {
        if (finalData.status === 'streaming') writes.push({ events: [...events] })
      },
      flushIntervalMs: 5,
    })

    await buffer.start('message-6', 'conversation-1', 'main')
    assert.equal(writes.length, 1)

    for (let i = 0; i < 50; i++) buffer.append('message-6', { type: 'thinking', content: `t${i}` })
    buffer.append('message-6', { type: 'tool_call', toolCallId: 'tool-1', toolName: 'read', input: '{}' })
    buffer.append('message-6', { type: 'tool_result', toolCallId: 'tool-1', result: 'ok' })
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(writes.length, 1, 'deltas and tool events must not rewrite the journal')

    buffer.append('message-6', {
      type: 'pi_assistant_entry', conversationId: 'conversation-1', messageId: 'message-6',
      entryId: 'entry-6', sessionFile: '/tmp/session-6.jsonl',
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(writes.length, 2, 'a commit mapping must be persisted immediately')

    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(writes.length, 2)
    await buffer.complete('message-6')
  })

  it('records the canonical Session file when a commit mapping arrives', async () => {
    const buffer = new StreamBuffer({
      flushFn: async () => {},
      flushIntervalMs: 60_000,
    })

    await buffer.start('message-5', 'conversation-1', 'main')
    buffer.append('message-5', {
      type: 'pi_assistant_entry',
      conversationId: 'conversation-1',
      messageId: 'message-5',
      entryId: 'assistant-entry-5',
      sessionFile: '/tmp/session-5.jsonl',
    })

    assert.equal(buffer.get('message-5')?.sessionFile, '/tmp/session-5.jsonl')
    await buffer.complete('message-5')
  })

  it('merges reasoning blocks within the same tool phase', async () => {
    const buffer = new StreamBuffer({
      flushFn: async () => {},
      flushIntervalMs: 60_000,
    })

    await buffer.start('message-4', 'conversation-1', 'main')
    buffer.append('message-4', { type: 'tool_call', toolCallId: 'tool-1', toolName: 'read', input: '{}' })
    buffer.append('message-4', { type: 'thinking', content: 'reason-1' })
    buffer.append('message-4', { type: 'text', content: 'intermediate text' })
    buffer.append('message-4', { type: 'thinking', content: 'reason-2' })
    buffer.append('message-4', { type: 'tool_call', toolCallId: 'tool-2', toolName: 'write', input: '{}' })

    buffer.getEvents('message-4')
    assert.deepEqual(
      buffer.get('message-4')?.segments.map(segment => segment.type),
      ['tool', 'thinking', 'text', 'tool']
    )
    const thinkingSegment = buffer.get('message-4')?.segments[1]
    assert.equal(thinkingSegment?.type, 'thinking')
    assert.equal(thinkingSegment && 'text' in thinkingSegment ? thinkingSegment.text : undefined, 'reason-1\n\nreason-2')

    await buffer.complete('message-4')
  })

  it('coalesces tool-argument deltas per tool call and resumes inside a merged range', async () => {
    const buffer = new StreamBuffer({ flushFn: async () => {}, flushIntervalMs: 60_000 })
    const live: any[] = []
    const delta = (toolCallId: string, inputDelta: string, toolName?: string) => buffer.append('message-7', {
      type: 'tool_call_delta', toolCallId, inputDelta, assistantMessageId: 'a-1', ...(toolName ? { toolName } : {}),
    })
    const shape = (events: any[]) => events.map(event => [event.type, event.toolCallId, event.inputDelta ?? event.content, event.toolName, event.eventSequence])

    await buffer.start('message-7', 'conversation-1', 'main')
    buffer.subscribe('message-7', event => { live.push(event) })
    delta('call-1', '{"pa')
    delta('call-1', 'th":', 'write')
    delta('call-1', '"a.md"}')
    delta('call-2', '{"x"')
    delta('call-2', ':1}', 'read')
    buffer.append('message-7', { type: 'text', content: 'done', assistantMessageId: 'a-1' })
    delta('call-2', ' ')

    // Live delivery is unchanged: one event per delta with its own sequence.
    assert.deepEqual(live.map(event => event.eventSequence), [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(live.slice(0, 3).map(event => event.inputDelta), ['{"pa', 'th":', '"a.md"}'])

    // Only adjacent deltas of the same tool call merge; the newest name wins.
    assert.deepEqual(shape(buffer.getEvents('message-7') as any[]), [
      ['tool_call_delta', 'call-1', '{"path":"a.md"}', 'write', 3],
      ['tool_call_delta', 'call-2', '{"x":1}', 'read', 5],
      ['text', undefined, 'done', undefined, 6],
      ['tool_call_delta', 'call-2', ' ', undefined, 7],
    ])

    // A cursor inside a merged range replays only the unseen arguments.
    assert.deepEqual(shape(buffer.getEvents('message-7', 2) as any[]), [
      ['tool_call_delta', 'call-1', '"a.md"}', 'write', 3],
      ['tool_call_delta', 'call-2', '{"x":1}', 'read', 5],
      ['text', undefined, 'done', undefined, 6],
      ['tool_call_delta', 'call-2', ' ', undefined, 7],
    ])
    assert.deepEqual(shape(buffer.getEvents('message-7', 4) as any[]).slice(0, 1), [['tool_call_delta', 'call-2', ':1}', 'read', 5]])

    // Merging must not mutate events already handed to live subscribers.
    assert.equal(live[0].inputDelta, '{"pa')
    assert.equal(live[0].toolName, undefined)
    await buffer.complete('message-7')
  })

  it('drops streamed arguments from the replay once the complete tool input arrives', async () => {
    const buffer = new StreamBuffer({ flushFn: async () => {}, flushIntervalMs: 60_000 })
    const live: any[] = []
    const delta = (toolCallId: string, inputDelta: string) => buffer.append('message-8', {
      type: 'tool_call_delta', toolCallId, toolName: 'write', inputDelta, assistantMessageId: 'a-1',
    })
    const shape = (events: any[]) => events.map(event => [event.type, event.toolCallId, event.inputDelta ?? event.input, event.eventSequence])

    await buffer.start('message-8', 'conversation-1', 'main')
    buffer.subscribe('message-8', event => { live.push(event) })
    delta('call-1', '{"a":')
    delta('call-1', '1}')
    buffer.append('message-8', { type: 'thinking', content: 'hm', assistantMessageId: 'a-1' })
    delta('call-1', ' ')
    delta('call-2', '{"b":2}')
    buffer.append('message-8', { type: 'tool_call', toolCallId: 'call-1', toolName: 'write', input: '{"a":1}', assistantMessageId: 'a-1' })

    // The deltas stay as empty placeholders (they fix the tool card's position
    // and keep every sequence), but their text is no longer sent a second time.
    const expected = [
      ['tool_call_delta', 'call-1', '', 2],
      ['thinking', undefined, undefined, 3],
      ['tool_call_delta', 'call-1', '', 4],
      ['tool_call_delta', 'call-2', '{"b":2}', 5],
      ['tool_call', 'call-1', '{"a":1}', 6],
    ]
    assert.deepEqual(shape(buffer.getEvents('message-8') as any[]), expected)
    // A cursor inside the emptied range still receives the complete input.
    assert.deepEqual(shape(buffer.getEvents('message-8', 1) as any[]), expected)
    assert.deepEqual(live.map(event => event.eventSequence), [1, 2, 3, 4, 5, 6])
    assert.deepEqual([live[0].inputDelta, live[1].inputDelta, live[3].inputDelta], ['{"a":', '1}', ' '])

    // A later tool call that reuses the id starts a fresh, untouched delta.
    delta('call-1', 'again')
    assert.deepEqual(shape(buffer.getEvents('message-8', 6) as any[]), [['tool_call_delta', 'call-1', 'again', 7]])
    await buffer.complete('message-8')
  })

  it('keeps the replay of a long tool-heavy run close to the size of its final inputs', async () => {
    const buffer = new StreamBuffer({ flushFn: async () => {}, flushIntervalMs: 60_000 })
    await buffer.start('message-9', 'conversation-1', 'main')
    let finalInputChars = 0
    for (let turn = 0; turn < 40; turn++) {
      const fields = { assistantMessageId: `a-${turn}`, conversationId: 'conversation-1', branchId: 'main', runGroupId: 'run' }
      buffer.append('message-9', { type: 'assistant_message_start', messageId: `a-${turn}`, runGroupId: 'run' })
      for (let chunk = 0; chunk < 500; chunk++) {
        buffer.append('message-9', { type: 'tool_call_delta', toolCallId: `call-${turn}`, toolName: 'write', inputDelta: 'abcd', ...fields })
      }
      const input = JSON.stringify({ text: 'abcd'.repeat(500) })
      finalInputChars += input.length
      buffer.append('message-9', { type: 'tool_call', toolCallId: `call-${turn}`, toolName: 'write', input, ...fields })
      buffer.append('message-9', { type: 'tool_result', toolCallId: `call-${turn}`, result: 'ok', ...fields })
    }

    const replay = buffer.getEvents('message-9')
    // 20,000 argument deltas were appended; four events per turn remain.
    assert.equal(replay.length, 40 * 4)
    assert.equal((replay.at(-1) as any).eventSequence, 40 * 503)
    assert.ok(JSON.stringify(replay).length < finalInputChars * 1.5, 'arguments must not be sent twice')
    await buffer.complete('message-9')
  })

  it('keeps only the newest screen snapshot of each terminal surface', async () => {
    const buffer = new StreamBuffer({ flushFn: async () => {}, flushIntervalMs: 60_000 })
    const live: any[] = []
    const output = (surfaceId: string, revision: number) => buffer.append('message-10', {
      type: 'agent_ui_tui_output', surfaceId, conversationId: 'conversation-1', branchId: 'main',
      revision, ansi: `screen-${revision}`, plainText: `screen-${revision}`,
    })
    const shape = (events: any[]) => events.map(event => [event.type, event.surfaceId, event.revision, event.eventSequence])

    await buffer.start('message-10', 'conversation-1', 'main')
    buffer.subscribe('message-10', event => { live.push(event) })
    output('surface-1', 2)
    output('surface-2', 2)
    buffer.append('message-10', { type: 'text', content: 'x' })
    output('surface-1', 3)
    output('surface-1', 4)

    assert.equal(live.length, 5, 'live subscribers still receive every snapshot')
    assert.deepEqual(shape(buffer.getEvents('message-10') as any[]), [
      ['agent_ui_tui_output', 'surface-2', 2, 2],
      ['text', undefined, undefined, 3],
      ['agent_ui_tui_output', 'surface-1', 4, 5],
    ])
    // Sequence gaps left by superseded snapshots do not disturb a cursor.
    assert.deepEqual(shape(buffer.getEvents('message-10', 3) as any[]), [['agent_ui_tui_output', 'surface-1', 4, 5]])
    assert.deepEqual(buffer.getEvents('message-10', 5), [])

    // After a surface closes, its last screen is no longer replaced.
    buffer.append('message-10', { type: 'agent_ui_tui_close', surfaceId: 'surface-1', conversationId: 'conversation-1', branchId: 'main', reason: 'done' })
    output('surface-1', 5)
    assert.deepEqual((buffer.getEvents('message-10', 3) as any[]).map(event => event.eventSequence), [5, 6, 7])
    await buffer.complete('message-10')
  })

  it('summarizes a replay by event type without exposing content', () => {
    const summary = summarizeReplay([
      { type: 'text', content: 'private answer' },
      { type: 'text', content: 'x'.repeat(3000) },
      { type: 'tool_result', toolCallId: 't', result: 'y'.repeat(9000) },
      { type: 'context_usage', tokens: 1 },
    ], 2)
    assert.match(summary, /^tool_result x1 \d+KB, text x2 \d+KB$/)
    assert.equal(summary.includes('private'), false)
  })
})
