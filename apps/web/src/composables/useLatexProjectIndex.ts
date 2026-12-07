// Labels, citation keys and macros of the LaTeX document the open file belongs
// to: every .tex/.bib/.sty file under the document's folder. Loaded on demand,
// refreshed when stale or after saves/builds, and dropped on workspace change.
import { shallowRef, watch, type Ref } from 'vue'
import { latexIndexFiles, mergeLatexSymbols, parseLatexIndexFile, type LatexFileSymbols } from '@/lib/latex-project-index'

interface LatexProjectIndexOptions {
  /** Workspace identity (Project id or the global workspace). */
  scope: Ref<string>
  /** Document folder ('' = workspace root); null turns the index off. */
  root: Ref<string | null>
  listFiles: () => Promise<string[]>
  readFile: (path: string) => Promise<string>
}

const STALE_MS = 30_000
const BATCH = 6

const relativeTo = (root: string, path: string) => (root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path)

export function useLatexProjectIndex({ scope, root, listFiles, readFile }: LatexProjectIndexOptions) {
  /** Parsed files by workspace path; symbol file names are relative to the root. */
  const files = shallowRef(new Map<string, LatexFileSymbols>())
  let loadedKey = ''
  let loadedAt = 0
  let sequence = 0

  const currentKey = () => (root.value === null ? '' : `${scope.value}\n${root.value}`)

  /** Reloads unless the index for the current root is younger than `maxAge` ms. */
  const refresh = async (maxAge = STALE_MS) => {
    const dir = root.value
    const key = currentKey()
    if (dir === null) return
    if (key === loadedKey && Date.now() - loadedAt < maxAge) return
    const request = ++sequence
    try {
      const paths = latexIndexFiles(await listFiles(), dir)
      const next = new Map<string, LatexFileSymbols>()
      for (let i = 0; i < paths.length; i += BATCH) {
        const batch = paths.slice(i, i + BATCH)
        const results = await Promise.allSettled(batch.map((path) => readFile(path)))
        if (request !== sequence) return
        results.forEach((result, index) => {
          if (result.status !== 'fulfilled') return
          const path = batch[index]
          next.set(path, parseLatexIndexFile(relativeTo(dir, path), result.value))
        })
      }
      if (request !== sequence || key !== currentKey()) return
      files.value = next
      loadedKey = key
      loadedAt = Date.now()
    } catch {
      // Completion falls back to the open file.
    }
  }

  watch(currentKey, (key, previous) => {
    if (key === previous) return
    sequence++
    files.value = new Map()
    loadedKey = ''
    if (key) void refresh()
  }, { immediate: true })

  /** Every indexed file's symbols except `path` (the open file is read live). */
  const symbolsExcept = (path: string): LatexFileSymbols =>
    mergeLatexSymbols([...files.value].filter(([file]) => file !== path).map(([, symbols]) => symbols))

  return { files, refresh, symbolsExcept }
}
