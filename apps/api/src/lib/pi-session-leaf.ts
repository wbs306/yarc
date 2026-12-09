import type { SessionManager } from '@earendil-works/pi-coding-agent'

/**
 * SessionManager reconstructs a file's leaf from its last physical JSONL entry.
 * A conversation's active path is resolved by PiSessionStore (newest event or
 * explicit selection), so a Runtime Worker restores that tip on startup.
 */
export const restoreSessionLeaf = (
  sessionManager: SessionManager,
  leafEntryId: string | null | undefined,
): boolean => {
  if (!leafEntryId || !sessionManager.getEntry(leafEntryId)) return false
  sessionManager.branch(leafEntryId)
  return true
}
