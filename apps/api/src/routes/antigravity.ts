import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { AntigravityPaperReferenceEvent, PaperReferenceInput, PaperReferenceResolution } from '@yarc/shared'
import { isAntigravityLookupId } from '../lib/antigravity-paper-id.js'
import { publicPdfUrl } from '../lib/antigravity-pdf-download.js'
import { checkYarcToolArguments, isYarcToolName, type YarcToolName } from '../lib/yarc-library-tool-contract.js'
import { createAntigravityPdfTickets, parseAntigravityReference, toAntigravityPaperDetails } from '../lib/antigravity-reference.js'
import type { AntigravityToolResult } from '../services/antigravity-papers.service.js'

export const antigravityPath = '/api/integrations/antigravity'

const requestSchema = z.object({ name: z.string(), args: z.record(z.unknown()) }).strict()
const resolveReferenceArgs = z.object({ reference: z.string().max(2200), title: z.string().max(500).optional() }).strict()
const openPdfArgs = z.object({ ticket: z.string().uuid() }).strict()

interface Options {
  resolveReference?: (input: PaperReferenceInput, localOnly: boolean) => Promise<PaperReferenceResolution | undefined>
  openPdf?: (event: AntigravityPaperReferenceEvent) => boolean
  token: string
  allowExternal: boolean
  execute: (name: YarcToolName, args: Record<string, unknown>) => Promise<AntigravityToolResult>
}

const digest = (token: string) => createHash('sha256').update(token).digest()
const maxBody = 70 * 1024 * 1024 // Fits one 50 MiB PDF in base64 plus JSON overhead.
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const asBoundedInt = (value: unknown, max: number) => value === undefined || (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max)

function checkPdfSource(paper: Record<string, unknown>): 'url' | 'none' | 'blocked' {
  if (paper.pdfPath) return 'blocked'
  const input = paper.pdfUrl || record(paper.openAccessPdf).url || (typeof paper.url === 'string' && /\.pdf(?:[?#]|$)/i.test(paper.url) ? paper.url : undefined)
  if (!input) return 'none'
  if (typeof input !== 'string') return 'blocked'
  try { publicPdfUrl(input); return 'url' } catch { return 'blocked' }
}

export function createAntigravityRoutes(options: Options) {
  const routes = new Hono()
  const pdfTickets = createAntigravityPdfTickets()
  const expected = options.token.length >= 32 ? digest(options.token) : null
  routes.post('/', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    if (!expected) return c.json({ error: { code: 'NOT_FOUND', message: 'Integration not enabled' } }, 404)
    const bearer = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    if (!bearer || !timingSafeEqual(expected, digest(bearer))) {
      c.header('WWW-Authenticate', 'Bearer')
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Integration token required' } }, 401)
    }
    return next()
  }, bodyLimit({ maxSize: maxBody, onError: c => c.json({ error: { code: 'BODY_TOO_LARGE', message: 'Request exceeds 70 MiB' } }, 413) }), async (c) => {
    const request = requestSchema.safeParse(await c.req.json().catch(() => null))
    const invalid = () => c.json({ error: { code: 'INVALID_ARGUMENTS', message: 'Invalid tool arguments or unsupported action' } }, 400)
    if (!request.success) return invalid()
    const { name, args } = request.data
    if (name === 'yarc_resolve_reference') {
      const parsed = resolveReferenceArgs.safeParse(args)
      if (!parsed.success) return invalid()
      const reference = parseAntigravityReference(parsed.data.reference, parsed.data.title)
      if (!reference) return invalid()
      const lookupFailed = () => c.json({ error: { code: 'LOOKUP_FAILED', message: 'Paper reference lookup failed' } }, 502)
      try {
        const result = await options.resolveReference?.(reference, !options.allowExternal)
        if (!result || result.status === 'error') return lookupFailed()
        const paper = result.localPaper || result.paper
        const project = (item: NonNullable<typeof paper>) => toAntigravityPaperDetails(item, pdfTickets, options.allowExternal)
        return c.json({
          status: result.status,
          paper: paper ? project(paper) : null,
          candidates: (result.candidates ?? []).slice(0, 8).map(project),
        })
      } catch { return lookupFailed() }
    }
    if (name === 'yarc_open_pdf') {
      const parsed = openPdfArgs.safeParse(args)
      if (!parsed.success) return invalid()
      const event = pdfTickets.get(parsed.data.ticket)
      if (!event) return c.json({ error: { code: 'PDF_TICKET_EXPIRED', message: 'Select the citation again before opening its PDF.' } }, 410)
      if (!options.openPdf?.(event)) {
        return c.json({ error: { code: 'READER_NOT_CONNECTED', message: 'No YARC reader window is connected. Open or refresh your YARC window and try again.' } }, 409)
      }
      return c.json({ delivered: true })
    }
    if (!isYarcToolName(name)) return invalid()
    // Accept the previous plugin's equivalent abstractLookup arguments.
    if (name === 'yarc_search_papers' && args.action === 'abstract' && typeof args.id === 'string') {
      const source = args.source
      if ((source !== 'ieee' && source !== 'semantic_scholar') || !isAntigravityLookupId(source, args.id)) return invalid()
      const key = source === 'ieee' ? 'articleNumber' : 'paperId'
      if (args[key] !== undefined) return invalid()
      args[key] = args.id
      delete args.id
    }
    if (!checkYarcToolArguments(name, args)) return invalid()
    const externalDisabled = () => c.json({ error: { code: 'EXTERNAL_SEARCH_DISABLED', message: 'External lookups and PDF downloads are disabled in the YARC server configuration.' } }, 403)
    const isSearchTool = name === 'yarc_search_papers'
    const action = isSearchTool ? args.action ?? 'search' : args.action
    const items = Array.isArray(args.papers) ? args.papers.map(record) : [record(args.paper ?? args)]
    if (!asBoundedInt(args.page, 100) || !asBoundedInt(args.limit, 100) ||
        ['papers', 'notes', 'paperIds', 'noteIds', 'ids'].some(key => {
          const value = args[key]
          return Array.isArray(value) && value.length > 100
        }) ||
        (action === 'preview' && items.length > 10)) return invalid()
    if (isSearchTool && (action === 'preview' || action === 'abstract' || (action === 'search' && args.source !== 'local')) && !options.allowExternal) {
      return externalDisabled()
    }
    const isImport = (isSearchTool && action === 'import') || (name === 'yarc_papers' && action === 'save' && args.type !== 'search' && args.importPdf === true)
    if (isImport || (isSearchTool && action === 'preview')) {
      const sources = [checkPdfSource(args), ...items.map(checkPdfSource)]
      if (sources.includes('blocked')) {
        return c.json({ error: { code: 'PDF_SOURCE_NOT_ALLOWED', message: 'Server-side PDF paths are not allowed. Use a public HTTPS PDF URL or send PDF bytes as pdfBase64 for imports.' } }, 400)
      }
      if (!options.allowExternal && (sources.includes('url') || args.extractMetadata === true)) return externalDisabled()
    }
    try {
      const result = await options.execute(name, args)
      if (result.details.providerFailed) {
        return c.json({ error: { code: args.source === 'local' ? 'LOOKUP_FAILED' : 'EXTERNAL_LOOKUP_FAILED', message: result.content[0]?.text || 'Search provider unavailable' } }, 502)
      }
      return c.json({ ...result.details, content: result.content, ...(result.isError ? { isError: true } : {}) })
    } catch {
      return c.json({ error: { code: 'TOOL_FAILED', message: 'YARC tool execution failed' } }, 502)
    }
  })
  return routes
}
