import { prisma as defaultPrisma } from '@yarc/db'
import { resolve } from 'node:path'
import { searchService } from './search.service.js'
import { LocalSearchQueryError } from './local-search-query.js'
import { searchCategoryService } from './search-category.service.js'
import { ieeeXploreService } from './ieee-xplore.service.js'
import { temporaryPdfService as builtinTemporaryPdfService, type TemporaryPdfDocument, type TemporaryPdfService } from './temporary-pdf.service.js'
import { categoryService } from './category.service.js'
import { importJobService, type RemoteImportPolicy } from './import-job.service.js'
import { noteService } from './note.service.js'
import { rankingService } from './ranking.service.js'
import { formatPathRelativeToWorkspace } from '../lib/agent-file-path.js'
import { loadMineruContentListV2, renderSummaryMarkdownFromV2 } from '../lib/mineru-content-v2.js'
import { paperService } from './paper.service.js'
import { config } from '../lib/config.js'
import { yarcToolDefinitions, type YarcToolName } from '../lib/yarc-library-tool-contract.js'

const PREVIEW_MODES = ['metadata', 'abstract', 'pages', 'full_text'] as const
type PreviewMode = typeof PREVIEW_MODES[number]

type PreviewOptions = {
  mode: PreviewMode
  startPage?: number
  endPage?: number
  maxChars?: number
  async: boolean
  retryFailed: boolean
}

const isPreviewMode = (value: unknown): value is PreviewMode =>
  typeof value === 'string' && PREVIEW_MODES.includes(value as PreviewMode)

const normalizePreviewPage = (value: unknown) => {
  if (value === undefined || value === null || value === '') return undefined
  const page = Number(value)
  return Number.isInteger(page) && page > 0 ? page : undefined
}

const normalizePreviewMaxChars = (value: unknown) => {
  if (value === undefined || value === null || value === '') return undefined
  const maxChars = Number(value)
  return Number.isInteger(maxChars) && maxChars > 0 ? Math.min(maxChars, 40_000) : undefined
}

const truncatePreviewText = (text: string, maxChars?: number) => {
  const normalized = text.trim()
  if (!maxChars || normalized.length <= maxChars) return { text: normalized, truncated: false }
  return {
    text: `${normalized.slice(0, maxChars).trim()}\n\n[truncated: content exceeded ${maxChars} characters]`,
    truncated: true,
  }
}

type RemoteToolContext = { previews: TemporaryPdfService; importPolicy: RemoteImportPolicy }
export type LibraryToolDatabase = Pick<typeof defaultPrisma, 'paper' | 'paperChunk' | 'category' | 'note'>
type LibraryTool = typeof yarcToolDefinitions[YarcToolName] & {
  execute: (toolCallId: string, args: Record<string, unknown>) => Promise<{
    content: { type: 'text'; text: string }[]
    details: object
    isError?: boolean
  }>
}

export function createYarcLibraryTools(cwd?: string, remote?: RemoteToolContext, prisma: LibraryToolDatabase = defaultPrisma): Record<YarcToolName, LibraryTool> {
  const workspaceCwd = resolve(cwd || config.dataDir)
  const toAgentWorkspacePath = (path: string) => formatPathRelativeToWorkspace(path, workspaceCwd, config.dataDir)
  const temporaryPdfService = remote?.previews ?? builtinTemporaryPdfService
  const errorSuffix = (err: unknown) => remote ? '' : `: ${(err as Error).message}`
  const operationError = (err: unknown) => remote ? 'Operation failed' : `Failed${errorSuffix(err)}`

  const normalizeSearchPaper = (paper: any, fallbackSource: 'ieee' | 'semantic_scholar' | 'local' = 'semantic_scholar') => ({
    id: String(paper.id || paper.paperId || paper.doi || paper.url || paper.title),
    paperId: paper.paperId || (paper.source === 'semantic_scholar' ? paper.id : undefined),
    title: String(paper.title || 'Untitled'),
    abstract: paper.abstract || undefined,
    authors: Array.isArray(paper.authors) ? paper.authors : [],
    year: typeof paper.year === 'number' ? paper.year : undefined,
    url: paper.url || undefined,
    pdfUrl: paper.pdfUrl || paper.openAccessPdf?.url || undefined,
    doi: paper.doi || undefined,
    arxivId: paper.arxivId || undefined,
    journal: paper.journal || undefined,
    venue: paper.venue || undefined,
    source: paper.source || fallbackSource,
    // Include all extra fields
    articleNumber: paper.articleNumber,
    publicationNumber: paper.publicationNumber,
    contentType: paper.contentType,
    provider: paper.provider,
    isEarlyAccess: paper.isEarlyAccess,
    fileName: paper.fileName,
    citationCount: paper.citationCount,
    referenceCount: paper.referenceCount,
    publicationDate: paper.publicationDate,
    publicationTypes: paper.publicationTypes,
    fieldsOfStudy: paper.fieldsOfStudy,
    openAccessPdf: paper.openAccessPdf,
    tldr: paper.tldr,
    similarity: paper.similarity,
    pageNumber: paper.pageNumber,
  })

  const findCategoryByName = async (name: string) => {
    const normalized = name.trim().toLowerCase()
    if (!normalized) return null
    const categories = await prisma.category.findMany()
    return categories.find(c => c.name.trim().toLowerCase() === normalized) || null
  }

  const findOrCreateCategory = async (name: string, parentId?: string | null) => {
    const existing = await findCategoryByName(name)
    if (existing) return existing
    return categoryService.create({ name: name.trim(), parentId: parentId || null })
  }

  const findSearchCategoryByName = (name: string) => {
    const normalized = name.trim().toLowerCase()
    return searchCategoryService.getCategories().find(c => c.name.trim().toLowerCase() === normalized) || null
  }

  const findOrCreateSearchCategory = (name: string, parentId?: string | null) => {
    const existing = findSearchCategoryByName(name)
    if (existing) return existing
    return searchCategoryService.createCategory(name.trim(), parentId || null)
  }

  return {
    yarc_search_papers: {
      ...yarcToolDefinitions.yarc_search_papers,
      async execute(_toolCallId: string, params: any) {
        try {
          const action = params.action || 'search'
          if (action === 'search') {
            if (typeof params.query !== 'string' || !params.query.trim()) {
              return { content: [{ type: 'text' as const, text: 'query is required for action=search' }], isError: true, details: {} }
            }
            const source = params.source || 'ieee'
            const field = params.field || 'all'
            const page = Number(params.page || 1)
            const limit = Number(params.limit || 20)
            let results
            if (source === 'local') {
              results = await searchService.searchLocalHybrid(params.query, field, limit, (page - 1) * limit, 0.5, params.paperId)
            } else if (source === 'ieee') {
              results = await searchService.searchIEEE(params.query, field, page, limit, params.yearFrom, params.yearTo, { earlyAccess: params.earlyAccess, publication: params.publication })
            } else {
              results = await searchService.searchSemanticScholar(params.query, field, page, limit, params.yearFrom, params.yearTo)
            }
            if (remote && results.error) {
              const provider = source === 'ieee' ? 'IEEE Xplore' : source === 'semantic_scholar' ? 'Semantic Scholar' : 'Local paper'
              return { content: [{ type: 'text' as const, text: `${provider} lookup failed. Check connectivity and access, or try again later.` }], isError: true, details: { providerFailed: true } }
            }
            const papers = results.papers || []
            const total = Number(results.total || papers.length || 0)
            const effectivePage = Number(results.page || page || 1)
            const effectiveLimit = Number(results.limit || limit || papers.length || 20)
            const totalPages = effectiveLimit > 0 ? Math.ceil(total / effectiveLimit) : 0
            const hasNextPage = totalPages > 0 && effectivePage < totalPages
            const nextPage = hasNextPage ? effectivePage + 1 : null
            let text = `Found ${total} papers. Showing page ${effectivePage} of ${totalPages}, ${papers.length} result(s) on this page.\n`
            text += hasNextPage
              ? `More results are available: call yarc_search_papers with action=search and page=${nextPage}, limit=${effectiveLimit}.\n`
              : 'No next page is available for this search.\n'
            if (papers.length > 10) text += `The tool returned ${papers.length} result(s); this text summary lists the first 10, while details contains all results.\n`
            text += '\n'
            for (const p of papers.slice(0, 10)) {
              const authors = p.authors?.slice(0, 3).join(', ') || 'Unknown'
              const venue = p.venue || p.journal || ''
              text += `**${p.title}**\nAuthors: ${authors}\nYear: ${p.year || 'N/A'}${venue ? ` | Venue: ${venue}` : ''}\n`
              if (p.abstract) text += source === 'semantic_scholar' ? `Abstract: ${p.abstract}\n` : `Abstract: ${p.abstract.slice(0, 180)}...\n`
              text += `ID: ${p.id || p.paperId || 'N/A'}\n\n`
            }
            return { content: [{ type: 'text' as const, text }], details: { papers, total, page: effectivePage, limit: effectiveLimit, totalPages, hasNextPage, nextPage, query: params.query, source, field, earlyAccess: params.earlyAccess, publication: params.publication, action } }
          }

          const sourcePaper = params.paper || (params.papers?.length === 1 ? params.papers[0] : undefined)
          const source = params.source || sourcePaper?.source || ((params.articleNumber || sourcePaper?.articleNumber) ? 'ieee' : 'semantic_scholar')
          if (!['local', 'ieee', 'semantic_scholar'].includes(source)) {
            return { content: [{ type: 'text' as const, text: `Unsupported paper source: ${source}` }], isError: true, details: { action, source } }
          }
          const sourceId = params.paperId
            || sourcePaper?.paperId
            || (source === 'semantic_scholar' && sourcePaper?.id)
            || (source === 'semantic_scholar' && (params.doi || sourcePaper?.doi) ? `DOI:${params.doi || sourcePaper.doi}` : undefined)
            || (source === 'semantic_scholar' && (params.arxivId || sourcePaper?.arxivId) ? `ARXIV:${params.arxivId || sourcePaper.arxivId}` : undefined)
            || (source === 'semantic_scholar' && (params.url || sourcePaper?.url) ? `URL:${params.url || sourcePaper.url}` : undefined)
          const articleNumber = params.articleNumber || sourcePaper?.articleNumber || (source === 'ieee' ? sourcePaper?.id : undefined)

          if (action === 'abstract') {
            let paperResult: any
            if (source === 'ieee') {
              const number = String(articleNumber || '').match(/(?:arnumber=|\/document\/)(\d{4,20})/i)?.[1] || String(articleNumber || '')
              if (!/^\d{4,20}$/.test(number)) return { content: [{ type: 'text' as const, text: 'articleNumber is required for IEEE action=abstract' }], isError: true, details: {} }
              paperResult = (await ieeeXploreService.fetchArticleAbstract(number)).papers[0]
            } else if (source === 'semantic_scholar') {
              if (!sourceId) return { content: [{ type: 'text' as const, text: 'paperId is required for Semantic Scholar action=abstract' }], isError: true, details: {} }
              paperResult = await searchService.fetchSemanticScholarPaper(String(sourceId))
            } else {
              return { content: [{ type: 'text' as const, text: 'action=abstract only supports ieee and semantic_scholar' }], isError: true, details: {} }
            }
            const complete = Boolean(paperResult?.abstract)
            const text = `${paperResult?.title || 'Untitled'}\nSource: ${source}\nAbstract complete: ${complete ? 'yes' : 'no'}\n${paperResult?.abstract || 'No abstract was provided by the source.'}`
            return { content: [{ type: 'text' as const, text }], details: { action, source, abstractComplete: complete, paper: paperResult, papers: paperResult ? [paperResult] : [] } }
          }

          if (action === 'preview') {
            const previewPapers = params.paper
              ? [params.paper]
              : Array.isArray(params.papers) && params.papers.length > 0
                ? params.papers
                : [params]

            const getPreviewOptions = (paper: any): PreviewOptions => {
              const value = (key: string, fallback: unknown) => paper && paper[key] !== undefined ? paper[key] : fallback
              const rawMode = value('mode', params.mode || 'full_text')
              if (!isPreviewMode(rawMode)) throw new Error(`Invalid preview mode: ${rawMode}`)
              const startPage = normalizePreviewPage(value('startPage', params.startPage))
              const endPage = normalizePreviewPage(value('endPage', params.endPage))
              if (rawMode === 'pages' && startPage !== undefined && endPage !== undefined && endPage < startPage) {
                throw new Error(`endPage (${endPage}) must be greater than or equal to startPage (${startPage})`)
              }
              return {
                mode: rawMode,
                startPage,
                endPage,
                maxChars: normalizePreviewMaxChars(value('maxChars', params.maxChars)),
                async: value('async', params.async) === true,
                retryFailed: value('retryFailed', params.retryFailed) === true,
              }
            }

            const getPreviewAbstract = async (paper: any, itemSource: string, sourceId?: string, articleNumber?: string) => {
              const provided = typeof paper?.abstract === 'string' ? paper.abstract.trim() : ''
              if (provided) return provided
              try {
                if (itemSource === 'ieee') {
                  const number = String(articleNumber || '').match(/(?:arnumber=|\/document\/)(\d{4,20})/i)?.[1] || String(articleNumber || '')
                  if (/^\d{4,20}$/.test(number)) return (await ieeeXploreService.fetchArticleAbstract(number)).papers[0]?.abstract || ''
                } else if (itemSource === 'semantic_scholar' && sourceId) {
                  return (await searchService.fetchSemanticScholarPaper(String(sourceId))).abstract || ''
                }
              } catch {
                // Abstract enrichment is best-effort; action=abstract remains available.
              }
              return ''
            }

            const previewFailureMessage = (error?: string) => `${(remote ? undefined : error) || 'MinerU parsing failed'} To retry this temporary PDF, call preview again with the same temporaryId and retryFailed=true.`

            const renderPreviewView = async (
              document: TemporaryPdfDocument,
              paper: any,
              itemSource: string,
              options: PreviewOptions,
              sourceId?: string,
              articleNumber?: string,
            ): Promise<{ path?: string; markdown?: string; truncated: boolean }> => {
              if (!document.path) throw new Error('MinerU parsing produced no readable path')
              if (!remote && options.mode === 'full_text' && options.maxChars === undefined) {
                return { path: document.path, truncated: false }
              }

              let body = ''
              if (options.mode === 'metadata') {
                body = [
                  `Title: ${document.title || paper?.title || 'Untitled'}`,
                  `Source: ${itemSource}`,
                  articleNumber ? `Article number: ${articleNumber}` : '',
                  sourceId ? `Paper ID: ${sourceId}` : '',
                  `Temporary ID: ${document.id}`,
                ].filter(Boolean).join('\n')
              } else if (options.mode === 'abstract') {
                const abstract = await getPreviewAbstract(paper, itemSource, sourceId, articleNumber)
                body = `${document.title || paper?.title || 'Untitled'}\n\nAbstract:\n${abstract || 'No abstract was provided by the source. Use action=abstract for a source-level abstract.'}`
              } else if (options.mode === 'pages') {
                const pages = await temporaryPdfService.getPages(document.id)
                const startPage = options.startPage || 1
                const endPage = options.endPage || startPage
                const selected = pages.filter((page) => page.page >= startPage && page.page <= endPage)
                if (!selected.length) throw new Error(`No parsed page text found for page range ${startPage}-${endPage}`)
                body = selected.map((page) => `[page ${page.page}]\n${page.text}`).join('\n\n')
              } else {
                body = await temporaryPdfService.readContent(document.id)
              }

              const out = truncatePreviewText(body, options.maxChars ?? (remote ? 40_000 : undefined))
              if (remote) return { markdown: out.text, truncated: out.truncated }
              const path = await temporaryPdfService.createView(document.id, out.text, {
                mode: options.mode,
                startPage: options.startPage,
                endPage: options.endPage,
                maxChars: options.maxChars,
                itemSource,
                sourceId,
                articleNumber,
              })
              return { path, truncated: out.truncated }
            }

            const previewOutput = (document: TemporaryPdfDocument, rendered: Awaited<ReturnType<typeof renderPreviewView>>) => rendered.path
              ? { path: rendered.path, sourcePath: document.path, readPath: toAgentWorkspacePath(rendered.path), truncated: rendered.truncated }
              : { markdown: rendered.markdown, truncated: rendered.truncated }

            if (previewPapers.length > 1) {
              const previews = await Promise.all(previewPapers.map(async (paper: any, index: number) => {
                const previewPaper = paper && typeof paper === 'object' ? paper : {}
                const itemSource = previewPaper.source || params.source || (previewPaper.articleNumber ? 'ieee' : 'semantic_scholar')
                const title = typeof previewPaper.title === 'string' && previewPaper.title.trim()
                  ? previewPaper.title.trim()
                  : `Paper ${index + 1}`
                const temporaryId = typeof previewPaper.temporaryId === 'string' && previewPaper.temporaryId.trim()
                  ? previewPaper.temporaryId.trim()
                  : undefined
                const base = { index, title, source: itemSource, readPath: undefined as string | undefined, ...(temporaryId ? { temporaryId } : {}) }

                if (!['local', 'ieee', 'semantic_scholar'].includes(itemSource)) {
                  return { ...base, status: 'unavailable' as const, retryable: false, error: `Unsupported paper source: ${itemSource}` }
                }

                let options: PreviewOptions
                try {
                  options = getPreviewOptions(previewPaper)
                } catch (err) {
                  return { ...base, status: 'unavailable' as const, retryable: false, error: remote ? 'Invalid preview options' : (err as Error).message }
                }

                try {
                  let document
                  let resolvedPaper = previewPaper
                  let sourceId = previewPaper.paperId
                    || (itemSource === 'semantic_scholar' && previewPaper.id)
                    || (itemSource === 'semantic_scholar' && previewPaper.doi ? `DOI:${previewPaper.doi}` : undefined)
                    || (itemSource === 'semantic_scholar' && previewPaper.arxivId ? `ARXIV:${previewPaper.arxivId}` : undefined)
                    || (itemSource === 'semantic_scholar' && previewPaper.url ? `URL:${previewPaper.url}` : undefined)
                  const articleNumber = previewPaper.articleNumber || (itemSource === 'ieee' ? previewPaper.id : undefined)
                  if (temporaryId) {
                    const current = temporaryPdfService.get(temporaryId)
                    if (!current) {
                      return { ...base, ...options, status: 'expired' as const, retryable: false, error: 'Temporary PDF not found or expired' }
                    }
                    // A temporaryId is always a retry/status check. Wait for
                    // the existing parse even if the model repeats async=true.
                    document = await temporaryPdfService.waitForReady(temporaryId, { timeoutMs: 180_000, retryFailed: options.retryFailed })
                  } else {
                    let pdfUrl = previewPaper.pdfUrl || previewPaper.openAccessPdf?.url
                    if (!pdfUrl && typeof previewPaper.url === 'string' && /\.pdf(?:[?#]|$)/i.test(previewPaper.url)) pdfUrl = previewPaper.url
                    if (!pdfUrl && itemSource === 'semantic_scholar' && sourceId) {
                      resolvedPaper = await searchService.fetchSemanticScholarPaper(String(sourceId))
                      pdfUrl = resolvedPaper.pdfUrl || resolvedPaper.openAccessPdf?.url
                    }
                    if (!pdfUrl && itemSource === 'ieee' && articleNumber) {
                      pdfUrl = `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${articleNumber}`
                    }
                    if (!pdfUrl || typeof pdfUrl !== 'string') {
                      return { ...base, ...options, status: 'unavailable' as const, retryable: false, error: 'No usable PDF URL is available for this result. Use action=abstract or provide pdfUrl.' }
                    }
                    const resolvedTitle = typeof resolvedPaper.title === 'string' && resolvedPaper.title.trim()
                      ? resolvedPaper.title.trim()
                      : title
                    document = options.async
                      ? await temporaryPdfService.create(pdfUrl, resolvedTitle, { retryFailed: options.retryFailed })
                      : await temporaryPdfService.ensureReady(pdfUrl, resolvedTitle, { timeoutMs: 180_000, retryFailed: options.retryFailed })
                  }

                  if (document.status === 'parsing') {
                    return {
                      ...base,
                      ...options,
                      title: document.title || title,
                      status: 'parsing' as const,
                      temporaryId: document.id,
                      retryable: true,
                      timedOut: document.timedOut,
                    }
                  }
                  if (document.status === 'failed' || !document.path) {
                    return {
                      ...base,
                      ...options,
                      title: document.title || title,
                      status: 'failed' as const,
                      temporaryId: document.id,
                      retryable: true,
                      error: previewFailureMessage(document.error),
                    }
                  }
                  const rendered = await renderPreviewView(document, resolvedPaper, itemSource, options, sourceId, articleNumber)
                  return {
                    ...base,
                    ...options,
                    title: document.title || title,
                    status: 'ready' as const,
                    temporaryId: document.id,
                    ...previewOutput(document, rendered),
                    expiresAt: document.expiresAt,
                  }
                } catch (err) {
                  return { ...base, ...options, status: 'failed' as const, retryable: true, error: previewFailureMessage((err as Error).message || 'PDF preview failed') }
                }
              }))
              const readyCount = previews.filter((preview) => preview.status === 'ready').length
              const parsingCount = previews.filter((preview) => preview.status === 'parsing').length
              const failedCount = previews.length - readyCount - parsingCount
              const status = readyCount === previews.length
                ? 'ready'
                : readyCount === 0 && parsingCount === previews.length
                  ? 'parsing'
                  : readyCount === 0
                    ? 'failed'
                    : 'partial'
              let text = `PDF preview batch: ${readyCount} ready, ${parsingCount} parsing, ${failedCount} failed out of ${previews.length}.`
              for (const preview of previews) {
                text += `\n\n${preview.index + 1}. ${preview.title} [${preview.status}]`
                if (preview.path) text += `\nPath (relative to current agent workspace): ${preview.readPath || toAgentWorkspacePath(preview.path)}`
                if (preview.mode) text += `\nMode: ${preview.mode}`
                if (preview.mode === 'pages') text += `\nPages: ${preview.startPage || 1}-${preview.endPage || preview.startPage || 1}`
                if (preview.temporaryId) text += `\nTemporary ID: ${preview.temporaryId}`
                if (preview.expiresAt) text += `\nExpires: ${preview.expiresAt}`
                if (preview.truncated) text += '\nContent was truncated to maxChars.'
                if (preview.error) text += `\nError: ${preview.error}`
              }
              if (parsingCount > 0) text += '\n\nSome items are still parsing. Retry with each item\'s corresponding temporaryId in papers; the retry checks/waits for that existing parse even if async=true.'
              const allFailed = previews.every((preview) => ['failed', 'unavailable', 'expired'].includes(preview.status))
              return {
                content: [{ type: 'text' as const, text }],
                ...(allFailed ? { isError: true } : {}),
                details: {
                  action,
                  status,
                  total: previews.length,
                  ready: readyCount,
                  parsing: parsingCount,
                  failed: failedCount,
                  retryable: previews.some((preview) => preview.retryable),
                  previews,
                  mode: params.mode || 'full_text',
                  startPage: params.startPage,
                  endPage: params.endPage,
                  maxChars: params.maxChars,
                  perPaperOptions: true,
                },
              }
            }

            const previewPaperInput = sourcePaper || params
            const options = getPreviewOptions(previewPaperInput)
            let previewPaper = previewPaperInput
            const resolvedSourceId = sourceId
            const resolvedArticleNumber = articleNumber
            const temporaryId = typeof (params.temporaryId || previewPaper?.temporaryId) === 'string'
              ? String(params.temporaryId || previewPaper.temporaryId).trim()
              : undefined
            let document
            if (temporaryId) {
              const current = temporaryPdfService.get(temporaryId)
              if (!current) return { content: [{ type: 'text' as const, text: 'Temporary PDF not found or expired' }], isError: true, details: { action, status: 'expired', temporaryId, ...options } }
              // A temporaryId is always a retry/status check. Wait for the
              // existing parse even if the model repeats async=true.
              document = await temporaryPdfService.waitForReady(temporaryId, { timeoutMs: 180_000, retryFailed: options.retryFailed })
            } else {
              let pdfUrl = params.pdfUrl || previewPaper.pdfUrl || previewPaper.openAccessPdf?.url
              if (!pdfUrl && typeof previewPaper.url === 'string' && /\.pdf(?:[?#]|$)/i.test(previewPaper.url)) pdfUrl = previewPaper.url
              if (!pdfUrl && source === 'semantic_scholar' && resolvedSourceId) {
                try {
                  previewPaper = await searchService.fetchSemanticScholarPaper(String(resolvedSourceId))
                  pdfUrl = previewPaper.pdfUrl || previewPaper.openAccessPdf?.url
                } catch (err) {
                  return { content: [{ type: 'text' as const, text: `Unable to resolve a Semantic Scholar PDF${errorSuffix(err)}` }], isError: true, details: { action, status: 'unavailable', source } }
                }
              }
              if (!pdfUrl && source === 'ieee' && resolvedArticleNumber) {
                pdfUrl = `https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${resolvedArticleNumber}`
              }
              if (!pdfUrl || typeof pdfUrl !== 'string') return { content: [{ type: 'text' as const, text: 'No usable PDF URL is available for this result. Use action=abstract or provide pdfUrl.' }], isError: true, details: { action, status: 'unavailable', source } }
              document = options.async
                ? await temporaryPdfService.create(pdfUrl, previewPaper.title, { retryFailed: options.retryFailed })
                : await temporaryPdfService.ensureReady(pdfUrl, previewPaper.title, { timeoutMs: 180_000, retryFailed: options.retryFailed })
            }
            if (document.status === 'parsing') {
              const message = document.timedOut
                ? 'PDF parsing timed out and is still running; retry with the same temporaryId. The tool checks/waits for that existing parse on retry.'
                : 'PDF is being parsed by MinerU; retry with the same temporaryId to check/wait for completion.'
              return { content: [{ type: 'text' as const, text: message }], details: { action, status: 'parsing', temporaryId: document.id, retryable: true, timedOut: document.timedOut, ...options } }
            }
            if (document.status === 'failed' || !document.path) {
              const error = previewFailureMessage(document.error)
              return { content: [{ type: 'text' as const, text: `PDF preview failed: ${error}` }], isError: true, details: { action, status: 'failed', temporaryId: document.id, retryable: true, error, ...options } }
            }
            const rendered = await renderPreviewView(document, previewPaper, source, options, resolvedSourceId, resolvedArticleNumber)
            const output = previewOutput(document, rendered)
            const presentation = output.readPath
              ? `Read the parsed Markdown with the built-in read tool.\nPath (relative to current agent workspace): ${output.readPath}`
              : 'Parsed Markdown is included in the result.'
            const text = `PDF preview is ready. ${presentation}\nTemporary ID: ${document.id}\nExpires: ${document.expiresAt || 'unknown'}\nMode: ${options.mode}${options.mode === 'pages' ? `\nPages: ${options.startPage || 1}-${options.endPage || options.startPage || 1}` : ''}${rendered.truncated ? '\nContent was truncated to maxChars.' : ''}`
            return { content: [{ type: 'text' as const, text }], details: { action, status: 'ready', temporaryId: document.id, ...output, title: document.title, source, expiresAt: document.expiresAt, ...options } }
          }

          if (action === 'import') {
            const importPapers = Array.isArray(params.papers) ? params.papers : (sourcePaper ? [sourcePaper] : [params])
            const usable = importPapers.filter((paper: any) => paper && (paper.title || paper.paperId || paper.id || paper.articleNumber || params.paperId || params.articleNumber))
            if (!usable.length) return { content: [{ type: 'text' as const, text: 'paper or papers is required for action=import' }], isError: true, details: {} }
            let categoryId = params.categoryId
            if (params.category) {
              const parent = params.parentCategory ? await findOrCreateCategory(params.parentCategory) : undefined
              categoryId = (await findOrCreateCategory(params.category, parent?.id)).id
            }
            const normalizedPapers = usable.map((paper: any) => {
              const provider = paper.source || source
              const providedId = paper.id || (provider === 'semantic_scholar' ? params.paperId : provider === 'ieee' ? params.articleNumber : undefined)
              return {
                ...paper,
                id: providedId || paper.id,
                source: provider,
                paperId: paper.paperId
                  || (provider === 'semantic_scholar' && paper.id ? paper.id : undefined)
                  || (provider === 'semantic_scholar' && paper.doi ? `DOI:${paper.doi}` : undefined)
                  || (provider === 'semantic_scholar' && paper.arxivId ? `ARXIV:${paper.arxivId}` : undefined)
                  || (provider === 'semantic_scholar' && paper.url ? `URL:${paper.url}` : undefined)
                  || (provider === 'semantic_scholar' && params.paperId ? params.paperId : undefined),
                articleNumber: paper.articleNumber || (provider === 'ieee' ? paper.id : undefined) || (provider === 'ieee' ? params.articleNumber : undefined),
              }
            })
            const job = importJobService.create({
              papers: normalizedPapers,
              workspaceCwd,
              ...(remote ? { remote: remote.importPolicy } : {}),
              categoryId,
              requirePdf: params.requirePdf !== false,
              extractMetadata: params.extractMetadata === true,
              removeFromSearchCategory: params.removeFromSearchCategory,
            })
            return { content: [{ type: 'text' as const, text: `Queued formal library import job ${job.id} for ${job.total} paper(s). The job will download PDFs, parse them, and create library papers.` }], details: { action, status: 'queued', job, jobId: job.id, total: job.total, categoryId } }
          }

          return { content: [{ type: 'text' as const, text: `Unsupported yarc_search_papers action: ${action}` }], isError: true, details: {} }
        } catch (err) {
          // Query syntax errors only echo the caller's own query, so they stay
          // visible to remote callers that otherwise get no internal details.
          if (err instanceof LocalSearchQueryError) {
            return { content: [{ type: 'text' as const, text: `Invalid local search query: ${err.message}` }], isError: true, details: { code: err.code } }
          }
          return { content: [{ type: 'text' as const, text: `yarc_search_papers ${params.action || 'search'} failed${errorSuffix(err)}` }], isError: true, details: {} }
        }
      },
    },
    yarc_categories: {
      ...yarcToolDefinitions.yarc_categories,
      async execute(_toolCallId: string, params: any) {
        try {
          const action = params.action
          const categoryType = params.type || 'library'

          if (action === 'list') {
            if (categoryType === 'search') {
              const categories = searchCategoryService.getCategoryTree()
              let text = 'Search categories:\n\n'
              const flatten = (cats: any[], level = 0) => {
                for (const cat of cats) {
                  text += `${'  '.repeat(level)}- **${cat.name}** (${cat.papers?.length || 0} papers) [ID: ${cat.id}]\n`
                  if (cat.children?.length) flatten(cat.children, level + 1)
                }
              }
              flatten(categories)
              return { content: [{ type: 'text' as const, text }], details: { categories, type: categoryType } }
            } else {
              const categories = await prisma.category.findMany({ include: { _count: { select: { papers: true } } }, orderBy: { name: 'asc' } })
              let text = 'Library categories:\n\n'
              for (const cat of categories) text += `- **${cat.name}** (${cat._count.papers} papers) [ID: ${cat.id}]${cat.parentId ? ` parent=${cat.parentId}` : ''}\n`
              return { content: [{ type: 'text' as const, text }], details: { categories, type: categoryType } }
            }
          }

          if (action === 'create') {
            if (!params.name) return { content: [{ type: 'text' as const, text: 'name is required for create' }], isError: true, details: {} }
            if (categoryType === 'search') {
              const category = findOrCreateSearchCategory(params.name, params.parentId)
              return { content: [{ type: 'text' as const, text: `Search category ready: ${category.name}. ID: ${category.id}` }], details: { category, type: categoryType } }
            } else {
              const existing = await findCategoryByName(params.name)
              if (existing) return { content: [{ type: 'text' as const, text: `Category exists: ${existing.name}. ID: ${existing.id}` }], details: { category: existing, type: categoryType } }
              const category = await categoryService.create({ name: params.name, parentId: params.parentId, color: params.color })
              return { content: [{ type: 'text' as const, text: `Category "${params.name}" created. ID: ${category.id}` }], details: { category, type: categoryType } }
            }
          }

          if (action === 'update') {
            const categoryIds: string[] = []
            if (params.id) categoryIds.push(params.id)
            if (params.ids && Array.isArray(params.ids)) categoryIds.push(...params.ids)
            if (categoryIds.length === 0) return { content: [{ type: 'text' as const, text: 'id or ids required for update' }], isError: true, details: {} }

            if (categoryType === 'search') {
              const results = []
              for (const id of categoryIds) {
                const updates: any = {}
                if (params.name !== undefined) updates.name = params.name
                if (params.parentId !== undefined) updates.parentId = params.parentId
                const category = searchCategoryService.updateCategory(id, updates)
                results.push(category)
              }
              const text = categoryIds.length === 1 ? `Search category updated: ${results[0].name}` : `${categoryIds.length} search categories updated`
              return { content: [{ type: 'text' as const, text }], details: { categories: results, type: categoryType } }
            } else {
              const data: any = {}
              if (params.name !== undefined) data.name = params.name
              if (params.parentId !== undefined) data.parentId = params.parentId
              if (params.color !== undefined) data.color = params.color
              const categories = []
              for (const id of categoryIds) {
                categories.push(await categoryService.update(id, data))
              }
              const text = categoryIds.length === 1 ? `Category updated` : `${categories.length} categories updated`
              return { content: [{ type: 'text' as const, text }], details: { categoryIds, categories, type: categoryType } }
            }
          }

          if (action === 'delete') {
            const categoryIds: string[] = []
            if (params.id) categoryIds.push(params.id)
            if (params.ids && Array.isArray(params.ids)) categoryIds.push(...params.ids)
            if (categoryIds.length === 0) return { content: [{ type: 'text' as const, text: 'id or ids required for delete' }], isError: true, details: {} }

            if (categoryType === 'search') {
              let totalPapers = 0
              for (const id of categoryIds) {
                const category = searchCategoryService.getCategory(id)
                if (category) {
                  totalPapers += category.papers.length
                  searchCategoryService.deleteCategory(id)
                }
              }
              const text = categoryIds.length === 1 ? `Search category deleted. ${totalPapers} papers removed.` : `${categoryIds.length} categories deleted. ${totalPapers} papers removed.`
              return { content: [{ type: 'text' as const, text }], details: { categoryIds, totalPapers, type: categoryType } }
            } else {
              const result = await categoryService.deleteMany(categoryIds)
              const text = `${result.deleted} categor${result.deleted === 1 ? 'y' : 'ies'} deleted. ${result.papersUncategorized} papers uncategorized.${result.missing ? ` ${result.missing} not found.` : ''}`
              return { content: [{ type: 'text' as const, text }], details: { categoryIds, ...result, type: categoryType } }
            }
          }

          return { content: [{ type: 'text' as const, text: 'Invalid action' }], isError: true, details: {} }
        } catch (err) {
          return { content: [{ type: 'text' as const, text: operationError(err) }], isError: true, details: {} }
        }
      },
    },
    yarc_papers: {
      ...yarcToolDefinitions.yarc_papers,
      async execute(_toolCallId: string, params: any) {
        try {
          const action = params.action
          const paperType = params.type || 'library'
          const rankingsFor = async (paper: any) => {
            const meta = (paper.metadata || {}) as any
            const name = paper.journal || paper.venue || meta.journal || meta.venue || ''
            return name ? await rankingService.getRankingsWithCustom(name) : { ccf: null, sci: null }
          }

          // === LIST ===
          if (action === 'list') {
            if (paperType === 'search') {
              if (!params.categoryId) return { content: [{ type: 'text' as const, text: 'categoryId required for type="search"' }], isError: true, details: {} }
              const papers = await Promise.all(searchCategoryService.getPapers(params.categoryId).map(async (p: any) => ({
                ...p,
                rankings: await rankingsFor(p),
              })))
              let text = `Search category contains ${papers.length} papers:\n\n`
              for (const p of papers.slice(0, 50)) {
                const ranks = [p.rankings?.ccf, p.rankings?.sci].filter(Boolean).join('/') || 'unranked'
                text += `- **${p.title}** (${p.year || 'N/A'}) [${p.source}] rank=${ranks} ID: ${p.id}\n`
              }
              return { content: [{ type: 'text' as const, text }], details: { papers, total: papers.length, type: paperType } }
            } else {
              const { categoryId, query, page = 1, limit = 50, includeAbstract = false } = params
              const where: any = {}
              if (categoryId) where.categoryId = categoryId
              if (query) where.OR = [{ title: { contains: query, mode: 'insensitive' } }, { abstract: { contains: query, mode: 'insensitive' } }]
              const skip = (page - 1) * limit
              const [rawPapers, total] = await Promise.all([
                prisma.paper.findMany({ where, select: { id: true, title: true, authors: true, year: true, abstract: includeAbstract, categoryId: true, metadata: true }, orderBy: { createdAt: 'desc' }, skip, take: limit }),
                prisma.paper.count({ where }),
              ])
              const papers = await Promise.all(rawPapers.map(async (p: any) => {
                const meta = (p.metadata || {}) as any
                const journal = meta.journal || null
                const venue = meta.venue || null
                return { ...p, journal, venue, rankings: await rankingsFor({ ...p, journal, venue }) }
              }))
              let text = `Library contains ${total} matching papers:\n\n`
              for (const p of papers) {
                const authors = p.authors?.slice(0, 2).join(', ') || 'Unknown'
                const ranks = [p.rankings?.ccf, p.rankings?.sci].filter(Boolean).join('/') || 'unranked'
                text += `- **${p.title}** (${p.year || 'N/A'}) - ${authors} rank=${ranks} [ID: ${p.id}]${p.categoryId ? ` cat=${p.categoryId}` : ' uncategorized'}\n`
                if (includeAbstract && p.abstract) text += `  Abstract: ${p.abstract.slice(0, 260)}...\n`
              }
              return { content: [{ type: 'text' as const, text }], details: { papers, total, page, limit, type: paperType } }
            }
          }

          // === READ ===
          if (action === 'read') {
            if (paperType !== 'library') return { content: [{ type: 'text' as const, text: 'read is only available for type="library" local papers' }], isError: true, details: { type: paperType } }
            const paperId = String(params.paperId || '').trim()
            if (!paperId) return { content: [{ type: 'text' as const, text: 'paperId is required for read' }], isError: true, details: {} }

            const mode = params.mode || 'metadata'
            const maxChars = Math.min(Math.max(Number(params.maxChars || 12000), 1000), 40000)
            const truncate = (text: string) => {
              const normalized = text.trim()
              if (normalized.length <= maxChars) return { text: normalized, truncated: false }
              return { text: `${normalized.slice(0, maxChars).trim()}\n\n[truncated: content exceeded ${maxChars} chars]`, truncated: true }
            }

            const paper = await prisma.paper.findUnique({
              where: { id: paperId },
              select: {
                id: true,
                title: true,
                authors: true,
                year: true,
                doi: true,
                arxivId: true,
                abstract: true,
                summary: true,
                parseStatus: true,
                embeddingStatus: true,
                metadata: true,
                parseResult: true,
              },
            })
            if (!paper) return { content: [{ type: 'text' as const, text: `Paper not found: ${paperId}` }], isError: true, details: {} }

            const meta = (paper.metadata || {}) as any
            const header = [
              `Title: ${paper.title}`,
              paper.authors?.length ? `Authors: ${paper.authors.join(', ')}` : '',
              paper.year ? `Year: ${paper.year}` : '',
              paper.doi ? `DOI: ${paper.doi}` : '',
              paper.arxivId ? `arXiv: ${paper.arxivId}` : '',
              meta.journal || meta.venue ? `Venue: ${meta.journal || meta.venue}` : '',
              `ID: ${paper.id}`,
            ].filter(Boolean).join('\n')

            if (mode === 'metadata') {
              const text = `${header}\nParse: ${paper.parseStatus}; Embedding: ${paper.embeddingStatus}${paper.abstract ? `\n\nAbstract:\n${paper.abstract}` : ''}`
              return { content: [{ type: 'text' as const, text }], details: { paper, mode, type: paperType } }
            }

            if (mode === 'summary') {
              if (!paper.summary) return { content: [{ type: 'text' as const, text: `${header}\n\nNo saved summary is available for this paper.` }], details: { paperId, mode, available: false, type: paperType } }
              const out = truncate(paper.summary)
              return { content: [{ type: 'text' as const, text: `${header}\n\n${out.text}` }], details: { paperId, mode, truncated: out.truncated, type: paperType } }
            }

            if (mode === 'chunks') {
              const take = Math.min(Math.max(Number(params.limit || 20), 1), 100)
              const chunks = await prisma.paperChunk.findMany({
                where: {
                  paperId,
                  ...(params.page ? { pageNumber: Number(params.page) } : {}),
                },
                select: { content: true, pageNumber: true, chunkIndex: true },
                orderBy: [{ pageNumber: 'asc' }, { chunkIndex: 'asc' }],
                take,
              })
              if (!chunks.length) return { content: [{ type: 'text' as const, text: `${header}\n\nNo chunks found for this paper/page.` }], details: { paperId, mode, chunks: [], type: paperType } }
              const body = chunks.map((chunk) => `[page ${chunk.pageNumber ?? '?'} chunk ${chunk.chunkIndex ?? '?'}]\n${chunk.content}`).join('\n\n')
              const out = truncate(body)
              return { content: [{ type: 'text' as const, text: `${header}\n\n${out.text}` }], details: { paperId, mode, count: chunks.length, truncated: out.truncated, type: paperType } }
            }

            if (!paper.parseResult) {
              return { content: [{ type: 'text' as const, text: `${header}\n\nParsed content is unavailable. Parse status: ${paper.parseStatus}` }], isError: true, details: { paperId, mode, type: paperType } }
            }

            if (mode === 'pages') {
              const parseResult = paper.parseResult as any
              const pages = Array.isArray(parseResult.pages) ? parseResult.pages : []
              const startPage = Number(params.page || params.startPage || 1)
              const endPage = Number(params.page || params.endPage || startPage)
              const selected = pages.filter((page: any) => Number(page.page || page.pageNumber) >= startPage && Number(page.page || page.pageNumber) <= endPage)
              if (!selected.length) return { content: [{ type: 'text' as const, text: `${header}\n\nNo parsed page text found for page range ${startPage}-${endPage}.` }], details: { paperId, mode, startPage, endPage, type: paperType } }
              const body = selected.map((page: any) => `[page ${page.page || page.pageNumber || '?'}]\n${page.text || page.content || page.md || ''}`).join('\n\n')
              const out = truncate(body)
              return { content: [{ type: 'text' as const, text: `${header}\n\n${out.text}` }], details: { paperId, mode, startPage, endPage, truncated: out.truncated, type: paperType } }
            }

            if (mode === 'full_text') {
              let body = ''
              try {
                const contentListV2 = await loadMineruContentListV2(paper.parseResult)
                body = renderSummaryMarkdownFromV2(contentListV2, {
                  includeReferences: false,
                  includePageFootnotes: false,
                  includeImages: true,
                  includeEquations: true,
                  includeTables: true,
                  includeAlgorithms: true,
                })
              } catch {
                const parseResult = paper.parseResult as any
                body = String(parseResult.text || parseResult.full_text || parseResult.markdown || '')
              }
              if (!body.trim()) return { content: [{ type: 'text' as const, text: `${header}\n\nNo full text could be rendered from parseResult.` }], isError: true, details: { paperId, mode, type: paperType } }
              const out = truncate(body)
              return { content: [{ type: 'text' as const, text: `${header}\n\n${out.text}` }], details: { paperId, mode, truncated: out.truncated, type: paperType } }
            }

            return { content: [{ type: 'text' as const, text: `Invalid read mode: ${mode}` }], isError: true, details: { type: paperType } }
          }

          // === SAVE ===
          if (action === 'save') {
            if (!params.papers || !Array.isArray(params.papers) || params.papers.length === 0) {
              return { content: [{ type: 'text' as const, text: 'papers array is required for save' }], isError: true, details: {} }
            }

            let categoryId: string | undefined
            if (params.category) {
              if (paperType === 'search') {
                const cat = findOrCreateSearchCategory(params.category, params.parentCategory ? findOrCreateSearchCategory(params.parentCategory).id : undefined)
                categoryId = cat.id
              } else {
                const parentCat = params.parentCategory ? await findOrCreateCategory(params.parentCategory) : undefined
                const cat = await findOrCreateCategory(params.category, parentCat?.id)
                categoryId = cat.id
              }
            } else {
              categoryId = params.categoryId
            }

            if (paperType === 'search') {
              if (!categoryId) return { content: [{ type: 'text' as const, text: 'category or categoryId required for type="search"' }], isError: true, details: {} }
              const normalized = params.papers.map((p: any) => normalizeSearchPaper(p, p?.source || 'semantic_scholar'))
              const saved = searchCategoryService.addPapers(categoryId, normalized)
              return { content: [{ type: 'text' as const, text: `Saved ${saved.length} papers to search category.` }], details: { papers: saved, categoryId, type: paperType } }
            } else {
              const savedPapers = []
              const errors: Array<{ title?: string; message: string }> = []
              const importPdf = !!params.importPdf
              const requirePdf = params.requirePdf !== false
              const extractMetadata = params.extractMetadata === true

              if (importPdf) {
                const job = importJobService.create({
                  papers: params.papers,
                  workspaceCwd,
                  ...(remote ? { remote: remote.importPolicy } : {}),
                  categoryId,
                  requirePdf,
                  extractMetadata,
                })
                return {
                  content: [{ type: 'text' as const, text: `Started background PDF import job ${job.id} for ${job.total} papers. Progress is shown in the top search bar.` }],
                  details: { job, type: paperType },
                }
              }

              for (const p of params.papers) {
                const paper = await prisma.paper.create({
                  data: {
                    title: p.title,
                    authors: p.authors || [],
                    year: p.year,
                    abstract: p.abstract,
                    doi: p.doi,
                    arxivId: p.arxivId,
                    url: p.url,
                    categoryId,
                    metadata: {
                      venue: p.venue,
                      journal: p.journal,
                      source: p.source,
                      provider: p.provider,
                      importPdfError: errors.find((e) => e.title === p.title)?.message,
                    }
                  }
                })
                savedPapers.push(paper)
              }

              // Auto-remove from search category if specified
              if (params.removeFromSearchCategory?.categoryId && params.removeFromSearchCategory?.paperIds?.length) {
                for (const searchPaperId of params.removeFromSearchCategory.paperIds) {
                  searchCategoryService.removePaper(params.removeFromSearchCategory.categoryId, searchPaperId)
                }
              }

              const failedText = errors.length ? ` Failed/skipped ${errors.length}.` : ''
              return { content: [{ type: 'text' as const, text: `Saved ${savedPapers.length} papers to library.${failedText}` }], details: { papers: savedPapers, errors, type: paperType } }
            }
          }

          // === CLASSIFY ===
          if (action === 'classify') {
            if (!params.paperIds || !Array.isArray(params.paperIds) || params.paperIds.length === 0) {
              return { content: [{ type: 'text' as const, text: 'paperIds array is required for classify' }], isError: true, details: {} }
            }

            let categoryId: string | undefined
            if (params.category) {
              const parentCat = params.parentCategory ? await findOrCreateCategory(params.parentCategory) : undefined
              const cat = await findOrCreateCategory(params.category, parentCat?.id)
              categoryId = cat.id
            } else {
              categoryId = params.categoryId
            }

            if (!categoryId) return { content: [{ type: 'text' as const, text: 'category or categoryId required for classify' }], isError: true, details: {} }

            const result = await paperService.updateCategory(params.paperIds, categoryId)
            const text = `${result.updated} paper(s) moved to category ${categoryId}${result.missing ? ` (${result.missing} not found)` : ''}`
            return { content: [{ type: 'text' as const, text }], details: { paperIds: params.paperIds, categoryId, ...result } }
          }

          // === UPDATE ===
          if (action === 'update') {
            const paperIds: string[] = []
            if (params.paperId) paperIds.push(params.paperId)
            if (params.paperIds && Array.isArray(params.paperIds)) paperIds.push(...params.paperIds)
            if (paperIds.length === 0) return { content: [{ type: 'text' as const, text: 'paperId or paperIds required for update' }], isError: true, details: {} }

            const data: any = {}
            if (params.title !== undefined) data.title = params.title
            if (params.authors !== undefined) data.authors = params.authors
            if (params.year !== undefined) data.year = params.year
            if (params.abstract !== undefined) data.abstract = params.abstract
            if (params.doi !== undefined) data.doi = params.doi
            if (params.arxivId !== undefined) data.arxivId = params.arxivId
            if (params.url !== undefined) data.url = params.url

            await prisma.paper.updateMany({ where: { id: { in: paperIds } }, data })
            const text = paperIds.length === 1 ? `Paper updated` : `${paperIds.length} papers updated`
            return { content: [{ type: 'text' as const, text }], details: { paperIds, count: paperIds.length } }
          }

          // === DELETE ===
          if (action === 'delete') {
            const paperIds: string[] = []
            if (params.paperId) paperIds.push(params.paperId)
            if (params.paperIds && Array.isArray(params.paperIds)) paperIds.push(...params.paperIds)
            if (paperIds.length === 0) return { content: [{ type: 'text' as const, text: 'paperId or paperIds required for delete' }], isError: true, details: {} }

            if (paperType === 'search') {
              if (!params.categoryId) return { content: [{ type: 'text' as const, text: 'categoryId required for type="search" delete' }], isError: true, details: {} }
              for (const id of paperIds) {
                searchCategoryService.removePaper(params.categoryId, id)
              }
              return { content: [{ type: 'text' as const, text: `${paperIds.length} papers deleted from search category.` }], details: { paperIds, count: paperIds.length, type: paperType } }
            } else {
              const result = await paperService.deleteMany(paperIds)
              const text = `${result.deleted} paper(s) deleted (including PDF directories).${result.missing ? ` ${result.missing} not found.` : ''}`
              return { content: [{ type: 'text' as const, text }], details: { paperIds, ...result, type: paperType } }
            }
          }

          return { content: [{ type: 'text' as const, text: 'Invalid action' }], isError: true, details: {} }
        } catch (err) {
          return { content: [{ type: 'text' as const, text: operationError(err) }], isError: true, details: {} }
        }
      },
    },
    yarc_notes: {
      ...yarcToolDefinitions.yarc_notes,
      async execute(_toolCallId: string, params: any) {
        try {
          const action = params.action

          // === SYNC ===
          if (action === 'sync') {
            const paperIds = [
              ...(params.paperId ? [String(params.paperId)] : []),
              ...(Array.isArray(params.paperIds) ? params.paperIds.map(String) : []),
            ]
            const uniquePaperIds = [...new Set(paperIds)]
            if (uniquePaperIds.length === 0) {
              return { content: [{ type: 'text' as const, text: 'paperId or paperIds is required for sync' }], isError: true, details: {} }
            }
            if (uniquePaperIds.length > 100) {
              return { content: [{ type: 'text' as const, text: 'At most 100 paper IDs can be synced at once' }], isError: true, details: {} }
            }
            const result = await noteService.syncFromFiles(uniquePaperIds)
            const text = `Note file sync checked ${result.matched} linked notes: ${result.synced} updated, ${result.unchanged} unchanged, ${result.missing} missing, ${result.failed} failed.`
            return { content: [{ type: 'text' as const, text }], details: result }
          }

          // === LIST ===
          if (action === 'list') {
            if (!params.paperId) return { content: [{ type: 'text' as const, text: 'paperId is required for list' }], isError: true, details: {} }
            const notes = await noteService.listByPaper(params.paperId, { kind: params.kind })
            let text = params.kind
              ? `Paper has ${notes.length} ${params.kind} notes:\n\n`
              : `Paper has ${notes.length} notes:\n\n`
            for (const note of notes.slice(0, 50)) {
              text += `- **${note.title || '(untitled)'}** [${note.kind}] ID: ${note.id}`
              if (note.pageNumber) text += ` page=${note.pageNumber}`
              text += `\n${String(note.content || note.highlightText || '').slice(0, 240)}\n`
            }
            return { content: [{ type: 'text' as const, text }], details: { notes, count: notes.length } }
          }

          // === CREATE ===
          if (action === 'create') {
            const notesToCreate: any[] = []

            // Batch mode
            if (params.notes && Array.isArray(params.notes)) {
              notesToCreate.push(...params.notes)
            }
            // Single mode
            else if (params.paperId && params.title) {
              notesToCreate.push({
                paperId: params.paperId,
                title: params.title,
                content: params.content,
                pageNumber: params.pageNumber,
                kind: params.kind || 'note',
              })
            }

            if (notesToCreate.length === 0) {
              return { content: [{ type: 'text' as const, text: 'notes array or (paperId + title) required for create' }], isError: true, details: {} }
            }

            const created = []
            for (const n of notesToCreate) {
              const note = await noteService.create({
                paperId: n.paperId,
                title: n.title,
                content: n.content,
                pageNumber: n.pageNumber,
                kind: n.kind || 'note'
              })
              created.push(note)
            }

            const text = created.length === 1 ? `Note created. ID: ${created[0].id}` : `${created.length} notes created.`
            return { content: [{ type: 'text' as const, text }], details: { notes: created, count: created.length } }
          }

          // === UPDATE ===
          if (action === 'update') {
            const noteIds: string[] = []
            if (params.noteId) noteIds.push(params.noteId)
            if (params.noteIds && Array.isArray(params.noteIds)) noteIds.push(...params.noteIds)
            if (noteIds.length === 0) return { content: [{ type: 'text' as const, text: 'noteId or noteIds required for update' }], isError: true, details: {} }

            const updates: any = {}
            if (params.title !== undefined) updates.title = params.title
            if (params.content !== undefined) updates.content = params.content
            if (params.pageNumber !== undefined) updates.pageNumber = params.pageNumber

            const updated = []
            for (const id of noteIds) {
              const note = await noteService.update(id, updates)
              updated.push(note)
            }

            const text = noteIds.length === 1 ? `Note updated. ID: ${updated[0].id}` : `${noteIds.length} notes updated.`
            return { content: [{ type: 'text' as const, text }], details: { notes: updated, count: updated.length } }
          }

          // === DELETE ===
          if (action === 'delete') {
            const noteIds: string[] = []
            if (params.noteId) noteIds.push(params.noteId)
            if (params.noteIds && Array.isArray(params.noteIds)) noteIds.push(...params.noteIds)
            if (noteIds.length === 0) return { content: [{ type: 'text' as const, text: 'noteId or noteIds required for delete' }], isError: true, details: {} }

            for (const id of noteIds) {
              await prisma.note.delete({ where: { id } })
            }

            const text = noteIds.length === 1 ? `Note deleted.` : `${noteIds.length} notes deleted.`
            return { content: [{ type: 'text' as const, text }], details: { noteIds, count: noteIds.length } }
          }

          return { content: [{ type: 'text' as const, text: 'Invalid action' }], isError: true, details: {} }
        } catch (err) {
          return { content: [{ type: 'text' as const, text: operationError(err) }], isError: true, details: {} }
        }
      },
    },
  }
}
