// Long main-thread work (such as replaying a buffered agent run) is cut into
// slices. Between slices the page handles input and paints, so the browser
// never reports the tab as unresponsive.

type YieldingScheduler = { yield?: () => Promise<void> }

/**
 * Resolve in a later task. Prefers scheduler.yield(), whose continuation runs
 * ahead of other queued tasks; otherwise a MessageChannel task, which unlike
 * setTimeout is neither clamped to 4 ms nor throttled in a background tab.
 */
export const yieldToMain = (): Promise<void> => {
  const scheduler = (globalThis as { scheduler?: YieldingScheduler }).scheduler
  if (typeof scheduler?.yield === 'function') return scheduler.yield()
  if (typeof MessageChannel === 'function') {
    return new Promise((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        // An open port keeps a Node test process alive.
        channel.port1.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  }
  return new Promise(resolve => setTimeout(resolve, 0))
}
