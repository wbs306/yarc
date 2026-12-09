export interface ChatFileReferences { current: boolean; paths: string[] }

/** Workspace references injected into a new chat turn (relative to the conversation, not the editor). */
export function parseChatFileReferences(content: string): ChatFileReferences {
  const paths = [...content.matchAll(/@file\s+([^@\s]+)/gi)].map(match => match[1])
  const readPath = content.match(/^\s*\/read\s+(\S+)/i)?.[1]
  if (readPath) paths.push(readPath)
  return { current: /@current\b/i.test(content), paths: [...new Set(paths)] }
}

export function parseVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`
}

export function chunkText(text: string, maxChunkSize = 1000, overlap = 200): string[] {
  const chunks: string[] = []
  const stepBack = Math.max(0, Math.min(overlap, maxChunkSize - 1))
  let start = 0
  while (start < text.length) {
    const end = Math.min(start + maxChunkSize, text.length)
    chunks.push(text.slice(start, end))
    if (end >= text.length) break
    start = end - stepBack
  }
  return chunks
}
