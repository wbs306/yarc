import { copyFile, lstat, mkdir, mkdtemp, opendir, realpath, rename, rm, utimes } from 'node:fs/promises'
import { dirname, extname, join, relative } from 'node:path'

const AUX_EXTENSIONS = new Set([
  '.aux', '.bbl', '.bcf', '.blg', '.fdb_latexmk', '.fls', '.idx', '.ilg', '.ind',
  '.lof', '.log', '.lot', '.nav', '.out', '.snm', '.toc', '.vrb',
])
const MAX_ENTRIES = 2000
const MAX_BYTES = 32 * 1024 * 1024

// Prepare an isolated copy. Never seed the PDF, SyncTeX, XDV or DVI: the next
// job must generate its own artifacts, even when none of the inputs changed.
export async function seedLatexOutput(from: string, to: string, stem: string, newerThanSeed: number): Promise<boolean> {
  let staging: string | undefined
  try {
    if (!(await lstat(from)).isDirectory() || await realpath(from) !== from) return false
    const state = await lstat(join(from, `${stem}.fdb_latexmk`))
    if (!state.isFile() || state.nlink !== 1 || !state.size) return false
    staging = await mkdtemp(join(dirname(to), '.seed-'))
    let entries = 0
    let bytes = 0
    const visit = async (dir: string, dest: string): Promise<void> => {
      for await (const entry of await opendir(dir)) {
        if (++entries > MAX_ENTRIES) throw new Error('LaTeX seed has too many entries')
        const input = join(dir, entry.name)
        const output = join(dest, entry.name)
        const info = await lstat(input)
        if (info.isSymbolicLink()) throw new Error('LaTeX seed contains a symbolic link')
        if (info.isDirectory()) {
          await visit(input, output)
          continue
        }
        if (relative(from, input) === 'build.log' || (!AUX_EXTENSIONS.has(extname(entry.name)) && !entry.name.endsWith('.run.xml'))) continue
        if (!info.isFile() || info.nlink !== 1 || info.mtimeMs >= newerThanSeed) throw new Error('Unsafe or changed LaTeX seed file')
        bytes += info.size
        if (bytes > MAX_BYTES) throw new Error('LaTeX seed exceeds the byte limit')
        await mkdir(dest, { recursive: true })
        await copyFile(input, output)
        await utimes(output, info.atime, info.mtime)
      }
    }
    await visit(from, staging)
    await rename(staging, to)
    return true
  } catch {
    return false
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}
