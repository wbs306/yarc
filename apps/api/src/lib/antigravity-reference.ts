import { randomUUID } from 'node:crypto'
import type { AntigravityPaperDetails, AntigravityPaperReferenceEvent, PaperReferenceInput, SearchPaper } from '@yarc/shared'
import { isAntigravityLookupId } from './antigravity-paper-id.js'

const ticketTtlMs = 10 * 60_000
const ticketLimit = 200

export function createAntigravityPdfTickets(now = Date.now) {
  const tickets = new Map<string, { event: AntigravityPaperReferenceEvent; expiresAt: number }>()
  return {
    issue(event: AntigravityPaperReferenceEvent) {
      const timestamp = now()
      for (const [id, ticket] of tickets) if (ticket.expiresAt <= timestamp) tickets.delete(id)
      if (tickets.size >= ticketLimit) {
        const oldest = tickets.keys().next().value
        if (oldest) tickets.delete(oldest)
      }
      const id = randomUUID()
      tickets.set(id, { event, expiresAt: timestamp + ticketTtlMs })
      return id
    },
    get(id: string) {
      const ticket = tickets.get(id)
      if (!ticket) return null
      if (ticket.expiresAt > now()) return ticket.event
      tickets.delete(id)
      return null
    },
  }
}

export function toAntigravityPaperDetails(paper: SearchPaper, tickets: ReturnType<typeof createAntigravityPdfTickets>, allowExternal: boolean): AntigravityPaperDetails {
  const title = paper.title.slice(0, 500) || 'Untitled'
  const authors = paper.authors.slice(0, 30).map(author => author.slice(0, 200))
  const year = paper.year ?? null
  const abstract = paper.abstract?.slice(0, 12000) ?? null
  const doi = paper.doi?.slice(0, 500) ?? null
  const journal = paper.journal?.slice(0, 300) ?? null
  const venue = paper.venue?.slice(0, 300) ?? journal
  let pdfTicket: string | null = null
  if (paper.source === 'local' && typeof paper.filePath === 'string' && paper.filePath) {
    pdfTicket = tickets.issue({ type: 'antigravity-paper-reference', kind: 'local', paperId: paper.id })
  } else if (paper.source !== 'local' && allowExternal) {
    const rawPdfUrl = paper.pdfUrl || paper.openAccessPdf?.url
    if (rawPdfUrl && rawPdfUrl.length <= 3000) {
      try {
        const url = new URL(rawPdfUrl)
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
          // The existing temporary reader/download path performs its own URL
          // and network safety validation. Never accept this URL from the panel.
          pdfTicket = tickets.issue({ type: 'antigravity-paper-reference', kind: 'external', paper: { title, authors, year, abstract, doi, journal, venue, arxivId: paper.arxivId, pdfUrl: url.href } })
        }
      } catch { /* Provider did not return an accessible PDF URL. */ }
    }
  }
  return { title, authors, year, abstract, doi, venue, source: paper.source, pdfTicket }
}

// Not a general URL opener. The integration can forward only paper identifiers.
export function parseAntigravityReference(href: string, suppliedTitle?: string): PaperReferenceInput | null {
  if (!href.startsWith('paper://')) return null
  try {
    const url = new URL(href)
    if (url.username || url.password || url.port || url.hash) return null
    const title = suppliedTitle?.trim() || undefined
    const value = decodeURIComponent(url.pathname.slice(1)).trim()
    const kind = url.hostname.toLowerCase()
    if (kind === 'search') {
      const title = url.searchParams.get('title')?.trim()
      const year = url.searchParams.get('year')
      if (value || !title || title.length > 500 || (year !== null && !/^\d{4}$/.test(year))) return null
      return { title, ...(year ? { year: Number(year) } : {}) }
    }
    if (url.search || !value) return null
    if (kind === 'local' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return { localPaperId: value, title }
    if (kind === 'doi' && value.length <= 500 && /^10\.\d{4,9}\/\S+$/i.test(value)) return { doi: value, title }
    if (kind === 'arxiv' && value.length <= 200 && /^(?:[a-z][a-z.\-]*\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i.test(value)) return { arxivId: value, title }
    if (kind === 'ieee' && isAntigravityLookupId('ieee', value)) return { ieeeArticleNumber: value, title }
    if ((kind === 's2' || kind === 'semantic-scholar') && /^[a-f0-9]{40}$/i.test(value)) return { semanticScholarId: value, title }
    return null
  } catch {
    return null
  }
}
