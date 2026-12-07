import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { LruCache } from './lru-cache'

// Editor state per open document, keyed by the CodeEditor `docKey`. Keeping
// the whole EditorState preserves undo history, selections, folds and preview
// state across file switches and editor remounts; the scroll snapshot restores
// the exact viewport. Kept outside the (lazy) editor component so callers can
// drop entries for closed or deleted files without loading CodeMirror.

export interface CachedEditorDocument {
  state: EditorState
  scroll: ReturnType<EditorView['scrollSnapshot']> | null
}

export const editorDocumentCache = new LruCache<string, CachedEditorDocument>(32)

export const forgetEditorDocuments = (predicate: (key: string) => boolean) => {
  editorDocumentCache.deleteWhere(predicate)
}
