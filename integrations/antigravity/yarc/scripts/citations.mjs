// This module also runs inside the sandboxed panel. Only the agreed inline
// Markdown syntax is accepted; arbitrary links and raw HTML never become UI.
export function parseCitations(markdown) {
  const citations = new Map()
  let fence = ''
  for (const line of markdown.slice(0, 120000).split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
      continue
    }
    if (marker) { fence = marker[1]; continue }
    if (/^(?: {4}|\t)/.test(line) || /^\s*>/.test(line)) continue
    const prose = line.replace(/(`+)(.*?)\1(?!`)/g, '')
    for (const match of prose.matchAll(/(?<![!\\])\[((?:\\.|[^\]\\\n])+)\]\((paper:\/\/[^\s()<>]+)\)/g)) {
      const title = match[1].replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1').trim()
      const reference = match[2]
      if (!title || title.length > 500 || reference.length > 2200) continue
      try {
        const url = new URL(reference)
        if (url.username || url.password || url.port || url.hash) continue
        const value = decodeURIComponent(url.pathname.slice(1)).trim()
        const kind = url.hostname.toLowerCase()
        let key
        if (kind === 'search') {
          if (value) continue
          const name = url.searchParams.get('title')?.trim().toLowerCase().replace(/\s+/g, ' ')
          if (name) key = `search:${name}:${url.searchParams.get('year') ?? ''}`
        } else if (!url.search) {
          if (kind === 'local' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) key = `local:${value.toLowerCase()}`
          if (kind === 'doi' && /^10\.\d{4,9}\/\S+$/i.test(value)) key = `doi:${value.toLowerCase()}`
          if (kind === 'arxiv' && /^(?:[a-z][a-z.\-]*\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i.test(value)) key = `arxiv:${value.toLowerCase()}`
          if (kind === 'ieee' && /^\d{4,20}$/.test(value)) key = `ieee:${value}`
          if (['s2', 'semantic-scholar'].includes(kind) && /^[a-f0-9]{40}$/i.test(value)) key = `s2:${value.toLowerCase()}`
        }
        if (key && !citations.has(key)) citations.set(key, { title, reference })
        if (citations.size >= 100) return [...citations.values()]
      } catch { /* Skip malformed citation targets. */ }
    }
  }
  return [...citations.values()]
}
