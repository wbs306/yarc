import { Annotation, Transaction, type ChangeSet, type Extension } from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import type * as Y from 'yjs'

// Two-way binding between a CodeMirror view and a LiveFile Y.Text.
//
// y-codemirror.next's ySync dispatches remote Y.Text changes as ordinary
// transactions, so CodeMirror's history() records them and Ctrl+Z can undo an
// agent's or another tab's edit. This binding marks every mirrored change with
// `addToHistory: false`: history maps the local undo stack through remote
// edits, and undo/redo only ever touch the user's own changes. Because the
// history lives in EditorState, it also survives editor state swaps.

export type YTextDelta = Array<{ insert?: unknown; delete?: number; retain?: number }>
type TextChange = { from: number; to: number; insert: string }

/** Marks transactions that mirror a Y.Text change made elsewhere. */
export const remoteTextChange = Annotation.define<boolean>()

/** Convert a Y.Text event delta into CodeMirror changes (old-document positions). */
export function yDeltaToChanges(delta: YTextDelta): TextChange[] {
  const changes: TextChange[] = []
  let pos = 0
  for (const op of delta) {
    if (op.insert != null) {
      if (typeof op.insert === 'string' && op.insert) changes.push({ from: pos, to: pos, insert: op.insert })
    } else if (op.delete != null) {
      changes.push({ from: pos, to: pos + op.delete, insert: '' })
      pos += op.delete
    } else if (op.retain != null) {
      pos += op.retain
    }
  }
  return changes
}

/** Apply a CodeMirror change set to a Y.Text in one Y transaction. */
export function applyChangesToYText(ytext: Y.Text, changes: ChangeSet, origin: unknown) {
  const apply = () => {
    // iterChanges reports old-document positions; track the shift caused by
    // the changes already applied to the Y.Text.
    let shift = 0
    changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const text = inserted.sliceString(0, inserted.length, '\n')
      if (toA > fromA) ytext.delete(fromA + shift, toA - fromA)
      if (text) ytext.insert(fromA + shift, text)
      shift += text.length - (toA - fromA)
    })
  }
  if (ytext.doc) ytext.doc.transact(apply, origin)
  else apply()
}

/**
 * Smallest single replacement turning `current` into `next`, or null when
 * equal. Used to bring a cached state up to date without resetting the cursor,
 * folds, or scroll position of unchanged regions.
 */
export function minimalTextChange(current: string, next: string): TextChange | null {
  if (current === next) return null
  const max = Math.min(current.length, next.length)
  let start = 0
  while (start < max && current.charCodeAt(start) === next.charCodeAt(start)) start++
  let endA = current.length
  let endB = next.length
  while (endA > start && endB > start && current.charCodeAt(endA - 1) === next.charCodeAt(endB - 1)) {
    endA--
    endB--
  }
  return { from: start, to: endA, insert: next.slice(start, endB) }
}

/** Annotations for programmatic document replacements that must not be undoable. */
export const nonHistoryAnnotations = () => [remoteTextChange.of(true), Transaction.addToHistory.of(false)]

/**
 * Keep the view and `ytext` in sync. The document must already equal
 * `ytext.toString()` when the extension becomes active.
 */
export function yTextSync(ytext: Y.Text): Extension {
  return ViewPlugin.define((view: EditorView) => {
    // A unique origin per view lets this view skip echoes of its own edits
    // while any other view bound to the same Y.Text still receives them.
    const origin = {}
    const observer = (event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin === origin) return
      const changes = yDeltaToChanges(event.delta as YTextDelta)
      if (changes.length) view.dispatch({ changes, annotations: nonHistoryAnnotations() })
    }
    ytext.observe(observer)
    return {
      update(update: ViewUpdate) {
        if (!update.docChanged) return
        for (const tr of update.transactions) {
          if (tr.docChanged && !tr.annotation(remoteTextChange)) applyChangesToYText(ytext, tr.changes, origin)
        }
      },
      destroy() {
        ytext.unobserve(observer)
      },
    }
  })
}
