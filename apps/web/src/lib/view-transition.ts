// Layout switches (side panel, chat, split modes, view changes) animate with
// the View Transitions API: the browser snapshots the old layout, Vue applies
// the new one, and the named panes (see main.css, `.vt-layout`) glide between
// their old and new boxes instead of jumping. Unsupported browsers, reduced
// motion and background tabs simply apply the change.
import { nextTick } from 'vue'

type Update = () => unknown

let enabled = true
let sequence = 0
const MAX_UPDATE_WAIT_MS = 220

/** Global switch (Settings → 界面动画). */
export function setLayoutAnimationsEnabled(value: boolean) {
  enabled = value
}

export function canAnimateLayout() {
  if (!enabled || typeof document === 'undefined' || typeof document.startViewTransition !== 'function') return false
  if (document.visibilityState !== 'visible') return false
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/**
 * Run `update` (sync or async; Vue's DOM patch is awaited) as an animated
 * layout change. `kind` is exposed as `data-vt-kind` on <html> so CSS can tune
 * a particular switch.
 */
export async function animateLayout(update: Update, kind = 'layout'): Promise<void> {
  if (!canAnimateLayout()) {
    await update()
    return
  }
  const root = document.documentElement
  const id = ++sequence
  // Names and "no CSS transitions" must be in place before the old snapshot.
  root.classList.add('vt-layout')
  root.dataset.vtKind = kind
  let run: Promise<void> | undefined
  const transition = document.startViewTransition(() => {
    run = (async () => {
      await update()
      await nextTick()
    })()
    // Rendering is paused until this settles. A slow update (network, a
    // confirmation dialog) must not freeze the page: after a short wait the
    // animation starts from whatever is on screen, and the rest of the update
    // lands in the live "new" image.
    return Promise.race([run.catch(() => {}), new Promise<void>((resolve) => window.setTimeout(resolve, MAX_UPDATE_WAIT_MS))])
  })
  const cleanup = () => {
    // A newer transition owns the classes now.
    if (id !== sequence) return
    root.classList.remove('vt-layout')
    delete root.dataset.vtKind
  }
  transition.finished.then(cleanup, cleanup)
  // Skipped transitions (a newer one started) reject `ready`; that is expected.
  transition.ready.catch(() => {})
  await transition.updateCallbackDone.catch(() => {})
  // Callers see the update's own result / error, as without the animation.
  // (The browser invokes the callback even for a skipped transition.)
  if (run) await run
  else await update()
}
