import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'

const reserved = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reserved.addSubnet(address, prefix)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reserved.addSubnet(address, prefix, 'ipv6')
}

export function isPublicPdfAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !reserved.check(address, 'ipv4')
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

export function publicPdfUrl(input: string): URL {
  const url = new URL(input.trim())
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hostname ||
      (isIP(hostname) ? !isPublicPdfAddress(hostname) : !hostname.includes('.') || hostname.endsWith('.localhost'))) {
    throw new Error('PDF sources must be public HTTPS URLs without credentials')
  }
  return url
}

/** Remote tool URLs are untrusted. Resolve and pin each hop, with no proxy or shared browser cookies. */
export async function downloadAntigravityPdf(input: string, maxBytes: number): Promise<Buffer> {
  let url = publicPdfUrl(input)
  const signal = AbortSignal.timeout(60_000)
  for (let hop = 0; hop <= 5; hop++) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await lookup(hostname, { all: true })
    if (!addresses.length || addresses.some(({ address }) => !isPublicPdfAddress(address))) {
      throw new Error('PDF host must resolve exclusively to public addresses')
    }
    const target = addresses[0]
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      request(url, {
        agent: false,
        signal,
        family: target.family,
        lookup: (_host, _options, done) => done(null, target.address, target.family),
        headers: { Accept: 'application/pdf', 'User-Agent': 'YARC/2.0 PDF Preview' },
      }, resolve).once('error', reject).end()
    })
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      response.destroy()
      if (hop === 5 || !response.headers.location) throw new Error('PDF redirect limit exceeded or location missing')
      url = publicPdfUrl(new URL(response.headers.location, url).href)
      continue
    }
    if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxBytes) {
      response.destroy()
      throw new Error('PDF download failed or exceeded the size limit')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > maxBytes) throw new Error('PDF exceeds the size limit')
      chunks.push(bytes)
    }
    const pdf = Buffer.concat(chunks, size)
    if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('URL did not return a PDF file')
    return pdf
  }
  throw new Error('PDF download failed')
}
