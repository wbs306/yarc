// Fuzzy matching for quick open (Ctrl+P): subsequence matching that prefers
// the file name, consecutive characters and word starts, like VS Code.

export interface FuzzyPathMatch {
  score: number
  /** Matched character indexes in the full path. */
  positions: number[]
}

const BOUNDARY = /[\\/_\-.\s]/

function subsequence(query: string, target: string, offset: number) {
  const lowerQuery = query.toLowerCase()
  const lowerTarget = target.toLowerCase()
  const positions: number[] = []
  let score = 0
  let previous = -2
  let qi = 0
  for (let ti = 0; ti < lowerTarget.length && qi < lowerQuery.length; ti++) {
    if (lowerTarget[ti] !== lowerQuery[qi]) continue
    let gain = 1
    if (ti === previous + 1) gain += 4
    if (ti === 0 || BOUNDARY.test(target[ti - 1])) gain += 3
    score += gain
    positions.push(ti + offset)
    previous = ti
    qi++
  }
  return qi === lowerQuery.length ? { score, positions } : null
}

export function fuzzyMatchPath(query: string, path: string): FuzzyPathMatch | null {
  const needle = query.replace(/\s+/g, '')
  if (!needle) return { score: 0, positions: [] }
  const slash = path.lastIndexOf('/')
  const name = path.slice(slash + 1)

  // A match inside the file name always beats one spread over directories.
  const inName = subsequence(needle, name, slash + 1)
  if (inName) {
    const prefix = name.toLowerCase().startsWith(needle.toLowerCase()) ? 20 : 0
    return { score: 100 + inName.score * 2 + prefix - name.length * 0.05, positions: inName.positions }
  }
  const inPath = subsequence(needle, path, 0)
  if (!inPath) return null
  return { score: inPath.score - path.length * 0.02, positions: inPath.positions }
}

export interface RankedPath<T> {
  item: T
  positions: number[]
}

/**
 * Best fuzzy matches first; items are de-duplicated by key (first wins) and
 * recently opened files get a small bonus.
 */
export function rankFuzzyPaths<T extends { key: string; path: string; recent?: boolean }>(
  query: string,
  items: Iterable<T>,
  limit: number,
): Array<RankedPath<T>> {
  const seen = new Set<string>()
  const scored: Array<{ item: T; score: number; positions: number[] }> = []
  for (const item of items) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    const match = fuzzyMatchPath(query, item.path)
    if (match) scored.push({ item, score: match.score + (item.recent ? 8 : 0), positions: match.positions })
  }
  scored.sort((a, b) => b.score - a.score || a.item.path.localeCompare(b.item.path))
  return scored.slice(0, limit).map(({ item, positions }) => ({ item, positions }))
}
