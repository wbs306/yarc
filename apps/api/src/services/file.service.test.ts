import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { FileNode } from '@yarc/shared'
import { config } from '../lib/config.js'
import { ANTIGRAVITY_TEMPORARY_PDF_DIR, isDefaultIgnoredDataPath } from '../lib/data-sync-policy.js'
import { assertGlobalFilesPathSafe } from '../lib/global-files-path.js'
import { FileService } from './file.service.js'

let testRoot = ''

const findNode = (nodes: FileNode[], path: string) => nodes.find(node => node.path === path)

before(async () => {
  testRoot = await mkdtemp(join(tmpdir(), 'yarc-file-service-test-'))
  await mkdir(join(testRoot, 'small', 'nested'), { recursive: true })
  await writeFile(join(testRoot, 'root.md'), '# root\n')
  await writeFile(join(testRoot, 'small', 'note.md'), '# note\n')
  await writeFile(join(testRoot, 'small', 'nested', 'deep.txt'), 'deep\n')

  await mkdir(join(testRoot, 'large', 'one'), { recursive: true })
  await mkdir(join(testRoot, 'large', 'two'), { recursive: true })
  await mkdir(join(testRoot, 'large', 'three'), { recursive: true })
  await writeFile(join(testRoot, 'large', 'one', 'a.txt'), 'a\n')
  await writeFile(join(testRoot, 'large', 'two', 'b.txt'), 'b\n')
  await writeFile(join(testRoot, 'large', 'three', 'c.txt'), 'c\n')

  await mkdir(join(testRoot, '.git'), { recursive: true })
  await mkdir(join(testRoot, '.venv'), { recursive: true })
  await mkdir(join(testRoot, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(testRoot, '.git', 'config'), '[core]\n')
  await writeFile(join(testRoot, '.venv', 'ignored.py'), 'pass\n')
  await writeFile(join(testRoot, 'node_modules', 'pkg', 'ignored.js'), 'module.exports = {}\n')
})

after(async () => {
  await rm(testRoot, { recursive: true, force: true })
})

describe('FileService adaptive file tree', () => {
  it('returns a complete recursive tree when the visible subtree is below the limit', async () => {
    const service = new FileService({ rootDir: testRoot, eagerTreeLimit: 20 })
    const tree = await service.getFileTree('small')

    const nested = findNode(tree, 'small/nested')
    assert.equal(nested?.type, 'directory')
    assert.deepEqual(nested?.children?.map(node => node.path), ['small/nested/deep.txt'])
    assert.equal(findNode(tree, 'small/note.md')?.type, 'file')
  })

  it('falls back to shallow directory nodes when the subtree exceeds the limit', async () => {
    const service = new FileService({ rootDir: testRoot, eagerTreeLimit: 3 })
    const tree = await service.getFileTree('large')

    assert.deepEqual(tree.map(node => node.path), ['large/one', 'large/three', 'large/two'])
    assert.ok(tree.every(node => node.type === 'directory' && node.children === undefined))
  })

  it('does not expose or overwrite the configured LaTeX artifact store', async t => {
    const previous = config.latexOutputDir
    t.after(() => { config.latexOutputDir = previous })
    const output = join(testRoot, 'compile-cache/latex')
    config.latexOutputDir = output
    await mkdir(output, { recursive: true })
    await writeFile(join(output, 'record.json'), '{}')
    const service = new FileService({ rootDir: testRoot })

    assert.ok(!(await service.getFileIndex()).some(path => path.startsWith('compile-cache/latex/')))
    await assert.rejects(assertGlobalFilesPathSafe(testRoot, join(output, 'record.json')), { code: 'PROTECTED_PATH' })
    await assert.rejects(service.createFile('compile-cache/latex/result.tex'), { code: 'FORBIDDEN' })
    await assert.rejects(service.renamePath('compile-cache', 'other'), { code: 'PROTECTED_PATH' })
  })

  it('keeps MCP preview files private without blocking the regular temporary reader content', async t => {
    const previous = config.dataDir
    t.after(() => { config.dataDir = previous })
    config.dataDir = join(testRoot, 'preview-workspace')
    const mcp = join(ANTIGRAVITY_TEMPORARY_PDF_DIR, 'fixture/content.md')
    const reader = 'temporary-pdfs/fixture/content.md'
    for (const [path, content] of [[mcp, 'MCP preview'], [reader, 'reader preview']]) {
      await mkdir(join(config.dataDir, dirname(path)), { recursive: true })
      await writeFile(join(config.dataDir, path), content)
    }
    // FILES_DIR may be an ancestor of DATA_DIR; exclude the actual cache root.
    const service = new FileService({ rootDir: testRoot })
    const tree = await service.getFileTree('preview-workspace')
    assert.ok(!tree.some(node => node.path.includes(ANTIGRAVITY_TEMPORARY_PDF_DIR)))
    assert.ok(!(await service.getFileIndex()).some(path => path.includes(ANTIGRAVITY_TEMPORARY_PDF_DIR)))
    assert.equal(isDefaultIgnoredDataPath(mcp), true)
    await assert.rejects(service.getFileContent(`preview-workspace/${mcp}`), { code: 'FORBIDDEN' })
    await assert.rejects(service.renamePath('preview-workspace', 'elsewhere'), { code: 'PROTECTED_PATH' })
    assert.equal((await service.getFileContent(`preview-workspace/${reader}`)).content, 'reader preview')
  })

  it('indexes nested files while excluding generated dependency and virtualenv folders', async () => {
    const service = new FileService({ rootDir: testRoot, eagerTreeLimit: 3 })
    const files = await service.getFileIndex()

    assert.ok(files.includes('small/nested/deep.txt'))
    assert.ok(files.includes('large/three/c.txt'))
    assert.ok(!files.some(path => path.startsWith('.git/')))
    assert.ok(!files.some(path => path.startsWith('.venv/')))
    assert.ok(!files.some(path => path.startsWith('node_modules/')))
  })
})
