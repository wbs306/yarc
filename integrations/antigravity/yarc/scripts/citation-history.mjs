import { parseCitations } from './citations.mjs'

const lineLimit = 4 * 1024 * 1024
const pageSize = 8
const pageBudget = 360 * 1024

export function visibleReplyText(entry) {
  if (entry?.type !== 'PLANNER_RESPONSE' || typeof entry.content !== 'string' || !entry.content.trim()) return null
  if (Array.isArray(entry.tool_calls) && entry.tool_calls.length) return null
  return entry.content
}

// Index byte ranges, not message bodies. Reading older pages never needs to
// keep the entire conversation or send its Markdown to the panel.
export async function indexFinalReplies(handle, size) {
  if (!size) return []
  let lineOffset = 0
  let length = 0
  let parts = []
  let hasUser = false
  let invalid = false
  let reply = null
  const replies = []
  const finishTurn = () => { if (hasUser && !invalid && reply) replies.push(reply) }
  const consumeLine = () => {
    if (length > lineLimit) {
      invalid = true
      return
    }
    const text = Buffer.concat(parts, length).toString('utf8')
    if (!text.trim()) return
    let entry
    try { entry = JSON.parse(text) } catch { invalid = true; return }
    if (entry?.type === 'USER_INPUT') {
      finishTurn()
      hasUser = true
      invalid = false
      reply = null
    } else if (hasUser && entry?.type === 'PLANNER_RESPONSE') {
      reply = visibleReplyText(entry) === null ? null : { offset: lineOffset, length }
    }
  }
  for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
    let position = 0
    while (position < chunk.length) {
      const newline = chunk.indexOf(10, position)
      const end = newline === -1 ? chunk.length : newline
      length += end - position
      if (length <= lineLimit) parts.push(chunk.subarray(position, end))
      else parts = []
      if (newline === -1) break
      consumeLine()
      lineOffset += length + 1
      length = 0
      parts = []
      position = newline + 1
    }
  }
  if (length) consumeLine()
  finishTurn()
  return replies
}

export async function readCitationPage(handle, replies, offset) {
  const groups = []
  const total = replies.length
  let bytes = 0
  for (let index = total - offset - 1; index >= 0 && groups.length < pageSize; index--) {
    const range = replies[index]
    const buffer = Buffer.alloc(range.length)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, range.offset)
    if (bytesRead !== range.length) return null
    let entry
    try { entry = JSON.parse(buffer.toString('utf8')) } catch { return null }
    const text = visibleReplyText(entry)
    if (text === null) return null
    const group = { replyNumber: index + 1, citations: parseCitations(text) }
    const groupBytes = Buffer.byteLength(JSON.stringify(group))
    if (groups.length && bytes + groupBytes > pageBudget) break
    groups.push(group)
    bytes += groupBytes
  }
  const nextOffset = offset + groups.length < total ? offset + groups.length : null
  return { groups, total, nextOffset }
}
