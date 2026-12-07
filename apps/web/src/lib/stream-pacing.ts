// Pacing for streamed assistant text. Network chunks arrive in uneven bursts;
// revealing an even share of the backlog on every display frame keeps the text
// flowing while bounding how far the display lags behind the stream.
//
// Each incoming chunk moves the drain deadline to now + STREAM_DRAIN_MS, and
// every frame reveals the share needed to finish exactly by that deadline.

/** Maximum time buffered text waits before it is fully shown (ms). */
export const STREAM_DRAIN_MS = 200

/**
 * Characters to reveal now.
 * @param backlog buffered characters not yet shown
 * @param elapsedMs time since the previous reveal
 * @param remainingMs time left until the drain deadline
 */
export function streamRevealCount(backlog: number, elapsedMs: number, remainingMs: number): number {
  if (backlog <= 0) return 0
  if (remainingMs <= elapsedMs) return backlog
  return Math.min(backlog, Math.max(1, Math.ceil((backlog * elapsedMs) / remainingMs)))
}

/** Do not split a UTF-16 surrogate pair (emoji, rare CJK) across two reveals. */
export function safeRevealEnd(text: string, count: number): number {
  if (count <= 0 || count >= text.length) return Math.max(0, Math.min(count, text.length))
  const code = text.charCodeAt(count - 1)
  return code >= 0xd800 && code <= 0xdbff ? count + 1 : count
}
