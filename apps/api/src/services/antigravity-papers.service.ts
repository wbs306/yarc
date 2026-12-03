import type { SearchPaper } from '@yarc/shared'
import { isAntigravityLookupId } from '../lib/antigravity-paper-id.js'
import { downloadAntigravityPdf, publicPdfUrl } from '../lib/antigravity-pdf-download.js'
import { config } from '../lib/config.js'
import { ANTIGRAVITY_TEMPORARY_PDF_DIR } from '../lib/data-sync-policy.js'
import type { YarcToolName } from '../lib/yarc-library-tool-contract.js'
import { TemporaryPdfService } from './temporary-pdf.service.js'
import { emitYarcLibraryChange } from './yarc-library-events.js'
import { createYarcLibraryTools, type LibraryToolDatabase } from './yarc-library-tools.service.js'

export type AntigravityToolResult = {
  content: { type: 'text'; text: string }[]
  details: Record<string, unknown>
  isError?: boolean
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const pick = (item: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]))
const publicUrl = (value: unknown) => {
  if (typeof value !== 'string') return undefined
  try { return publicPdfUrl(value).href } catch { return undefined }
}

function getAbstractLookup(paper: Record<string, unknown>, source: SearchPaper['source']) {
  if (source !== 'ieee' && source !== 'semantic_scholar') return undefined
  const candidates = source === 'ieee' ? [paper.articleNumber, paper.id]
    : [paper.paperId, paper.id, paper.doi && `DOI:${paper.doi}`, paper.arxivId && `ARXIV:${paper.arxivId}`]
  const id = candidates.find((candidate): candidate is string => typeof candidate === 'string' && isAntigravityLookupId(source, candidate))
  if (!id) return undefined
  return source === 'ieee'
    ? { action: 'abstract' as const, source, articleNumber: id }
    : { action: 'abstract' as const, source, paperId: id }
}

function toPaper(value: unknown, fallbackSource?: unknown) {
  const paper = record(value)
  const source = fallbackSource ?? paper.source ?? 'local'
  const provider = source === 'ieee' || source === 'semantic_scholar' ? source : 'local'
  const abstractLookup = getAbstractLookup(paper, provider)
  const title = typeof paper.title === 'string' && paper.title.trim() ? paper.title : 'Untitled'
  const id = typeof paper.id === 'string' ? paper.id : abstractLookup?.source === 'ieee' ? abstractLookup.articleNumber : abstractLookup?.paperId
  const label = title.slice(0, 500).replace(/\s+/g, ' ').trim().replace(/[\\\[\]`*_]/g, '\\$&')
  const encoded = (value: string) => encodeURIComponent(Buffer.from(value).toString('utf8')).replace(/[()'!*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  const reference = provider === 'local' && id ? `paper://local/${encoded(id)}`
    : typeof paper.doi === 'string' && paper.doi ? `paper://doi/${encoded(paper.doi)}`
      : typeof paper.arxivId === 'string' && paper.arxivId ? `paper://arxiv/${encoded(paper.arxivId)}`
        : abstractLookup?.source === 'ieee' ? `paper://ieee/${encoded(abstractLookup.articleNumber)}`
          : abstractLookup?.paperId && /^[a-f0-9]{40}$/i.test(abstractLookup.paperId) ? `paper://s2/${encoded(abstractLookup.paperId)}`
            : `paper://search?title=${encoded(title.slice(0, 500))}${typeof paper.year === 'number' ? `&year=${paper.year}` : ''}`
  const meta = record(paper.metadata)
  const openAccess = record(paper.openAccessPdf)
  const openAccessUrl = publicUrl(openAccess.url)
  // Expose paper data and reusable provider identifiers, not filesystem fields,
  // arbitrary database metadata, or raw parser responses.
  return {
    ...pick(paper, ['paperId', 'authors', 'year', 'doi', 'arxivId', 'abstract', 'summary', 'rankings', 'categoryId',
      'parseStatus', 'embeddingStatus', 'summaryStatus', 'journal', 'venue', 'articleNumber', 'publicationNumber',
      'contentType', 'provider', 'isEarlyAccess', 'accessType', 'citationCount', 'referenceCount', 'publicationDate',
      'publicationTypes', 'fieldsOfStudy', 'tldr', 'similarity', 'pageNumber', 'snippet', 'savedAt']),
    ...(typeof meta.journal === 'string' && paper.journal == null ? { journal: meta.journal } : {}),
    ...(typeof meta.venue === 'string' && paper.venue == null ? { venue: meta.venue } : {}),
    id: id ?? reference, title, source: provider,
    url: publicUrl(paper.url), pdfUrl: publicUrl(paper.pdfUrl),
    openAccessPdf: openAccessUrl ? { url: openAccessUrl, status: typeof openAccess.status === 'string' ? openAccess.status : undefined } : undefined,
    abstractTruncated: false,
    ...(abstractLookup ? { abstractLookup } : {}),
    reference, citationMarkdown: `[${label}](${reference})`,
  }
}

function toCategory(value: unknown): Record<string, unknown> {
  const category = record(value)
  return {
    ...pick(category, ['id', 'name', 'parentId', 'color', 'createdAt', 'updatedAt', '_count']),
    ...(Array.isArray(category.papers) ? { papers: category.papers.map(paper => toPaper(paper)) } : {}),
    ...(Array.isArray(category.children) ? { children: category.children.map(toCategory) } : {}),
  }
}

function projectDetails(details: Record<string, unknown>) {
  const { paper, papers, category, categories, notes, job, ...output } = details
  return {
    ...output,
    ...(paper ? { paper: toPaper(paper, details.source) } : details.action === 'abstract' ? { paper: null } : {}),
    ...(Array.isArray(papers) ? { papers: papers.map(item => toPaper(item, details.source ?? (details.type === 'library' ? 'local' : undefined))) } : {}),
    ...(category ? { category: toCategory(category) } : {}),
    ...(Array.isArray(categories) ? { categories: categories.map(toCategory) } : {}),
    ...(Array.isArray(notes) ? { notes: notes.map(note => pick(record(note), ['id', 'paperId', 'title', 'content', 'kind', 'pageNumber', 'highlightText', 'highlightRect', 'createdAt', 'updatedAt'])) } : {}),
    ...(job ? { job: pick(record(job), ['id', 'status', 'total', 'completed', 'failed', 'pdfFailed', 'metadataOnly',
      'categoryId', 'requirePdf', 'extractMetadata', 'removeFromSearchCategory', 'createdAt', 'updatedAt']) } : {}),
  }
}

export function createAntigravityLibraryExecutor(allowExternal: boolean, { previews, db }: { previews?: TemporaryPdfService; db?: LibraryToolDatabase } = {}) {
  const downloadPdf = (url: string) => downloadAntigravityPdf(url, config.maxFileSize)
  const tools = createYarcLibraryTools(undefined, {
    previews: previews ?? new TemporaryPdfService({ storageDirectory: ANTIGRAVITY_TEMPORARY_PDF_DIR, downloadPdf }),
    importPolicy: { allowExternal, downloadPdf },
  }, db)
  return async (name: YarcToolName, args: Record<string, unknown>): Promise<AntigravityToolResult> => {
    const result = await tools[name].execute(crypto.randomUUID(), args)
    // The Pi host emits the same change events after tool completion. Do not
    // broadcast an Antigravity search into open YARC conversations.
    if (!result.isError && args.action !== 'list' && args.action !== 'read') emitYarcLibraryChange(name, args, result.details)
    return { ...result, details: projectDetails(record(result.details)) }
  }
}
