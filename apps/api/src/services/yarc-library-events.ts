import { sseHub } from '../lib/sse.js'

// Both tool hosts refresh library and note views after successful operations.
export function emitYarcLibraryChange(toolName: string, args: any, details: any) {
  // yarc_categories
  if (toolName === 'yarc_categories') {
    const categoryType = details.type || args?.type || 'library'
    const action = args?.action || 'unknown'

    if (categoryType === 'search') {
      sseHub.emit({
        type: 'search-categories-changed',
        toolName,
        action,
        categoryId: details.category?.id || details.categoryId || details.categoryIds?.[0] || args?.categoryId || args?.id,
        at: new Date().toISOString(),
      })
    } else {
      sseHub.emit({ type: 'categories-changed', toolName, action, at: new Date().toISOString() })
      sseHub.emit({ type: 'library-changed', toolName, at: new Date().toISOString() })
    }
    return
  }

  // yarc_papers
  if (toolName === 'yarc_papers') {
    const paperType = details.type || args?.type || 'library'
    const action = args?.action || 'unknown'

    if (action === 'save') {
      if (paperType === 'search') {
        sseHub.emit({
          type: 'search-categories-changed',
          toolName,
          categoryId: details.categoryId || args?.categoryId,
          at: new Date().toISOString(),
        })
      } else {
        const paperIds = details.papers?.map((p: any) => p.id).filter(Boolean) || []
        sseHub.emit({ type: 'library-changed', toolName, paperIds, at: new Date().toISOString() })
        sseHub.emit({ type: 'categories-changed', toolName, at: new Date().toISOString() })
      }
    } else if (action === 'classify' || action === 'update') {
      const paperIds = details.paperIds || args?.paperIds || []
      sseHub.emit({ type: 'library-changed', toolName, paperIds, at: new Date().toISOString() })
      sseHub.emit({ type: 'categories-changed', toolName, at: new Date().toISOString() })
    } else if (action === 'delete') {
      const paperIds = details.paperIds || args?.paperIds || []
      if (paperType === 'search') {
        sseHub.emit({
          type: 'search-categories-changed',
          toolName,
          categoryId: args?.categoryId,
          at: new Date().toISOString(),
        })
      } else {
        sseHub.emit({ type: 'library-changed', toolName, paperIds, at: new Date().toISOString() })
      }
    }
    return
  }

  // yarc_notes
  if (toolName === 'yarc_notes') {
    const action = args?.action || 'unknown'
    if (action === 'sync') {
      const changedPaperIds = Array.isArray(details.changedPaperIds) ? details.changedPaperIds : []
      for (const changedPaperId of changedPaperIds) {
        sseHub.emit({
          type: 'notes-changed',
          toolName,
          action,
          paperId: changedPaperId,
          noteIds: Array.isArray(details.items)
            ? details.items.filter((item: any) => item.paperId === changedPaperId && item.status === 'synced').map((item: any) => item.noteId)
            : [],
          at: new Date().toISOString(),
        })
      }
      return
    }

    const noteIds = details.notes?.map((n: any) => n.id).filter(Boolean) || details.noteIds || args?.noteIds || []
    const paperIdFromNotes = details.notes?.[0]?.paperId || args?.paperId

    sseHub.emit({
      type: 'notes-changed',
      toolName,
      action,
      paperId: paperIdFromNotes,
      noteIds,
      at: new Date().toISOString(),
    })
    return
  }
}
