import assert from 'node:assert/strict'
import test from 'node:test'
import { parseChatFileReferences, type ResolvedWorkspaceFileReference } from '@yarc/shared'
import { inspectChatReferences, isPublicSharedFilePath, scopeChatResource } from './chat-scope'

test('library papers are available to every chat scope', () => {
  const paper = { type: 'paper' as const, paperId: 'p1', title: 'Paper' }
  assert.deepEqual(scopeChatResource(paper, null, null), { resource: paper, notice: '' })
  assert.deepEqual(scopeChatResource(paper, null, 'project-a'), { resource: paper, notice: '' })
})

test('files keep their path when chat and file share a workspace', () => {
  const file = { type: 'file' as const, path: 'notes/a.md', name: 'a.md' }
  assert.deepEqual(scopeChatResource(file, null, null), { resource: file, notice: '' })
  assert.deepEqual(scopeChatResource(file, 'project-a', 'project-a'), { resource: file, notice: '' })
})

test('project chats reference public global files through ../../', () => {
  const file = { type: 'file' as const, path: 'temporary-pdfs/x/content.md', name: 'x.md' }
  assert.deepEqual(scopeChatResource(file, null, 'project-a'), {
    resource: { ...file, path: '../../temporary-pdfs/x/content.md' },
    notice: '',
  })
})

test('protected global files are rejected with a notice', () => {
  const protectedFile = { type: 'file' as const, path: 'papers/p1/full.md' }
  const result = scopeChatResource(protectedFile, null, 'project-a')
  assert.equal(result.resource, null)
  assert.match(result.notice, /受保护目录/)
})

test('research project files are referenced from global and other project chats', () => {
  const projectFile = { type: 'file' as const, path: 'main.tex', name: 'main.tex' }
  const expected = { resource: { ...projectFile, projectId: 'project-a' }, notice: '' }
  assert.deepEqual(scopeChatResource(projectFile, 'project-a', null), expected)
  assert.deepEqual(scopeChatResource(projectFile, 'project-a', 'project-b'), expected)
})

test('public shared paths exclude protected roots, hidden segments and traversal', () => {
  assert.equal(isPublicSharedFilePath('notes/a.md'), true)
  assert.equal(isPublicSharedFilePath('.env.example'), true)
  assert.equal(isPublicSharedFilePath('projects/x/main.tex'), false)
  assert.equal(isPublicSharedFilePath('.pi/agent/auth.json'), false)
  assert.equal(isPublicSharedFilePath('notes/.secret'), false)
  assert.equal(isPublicSharedFilePath('notes/../papers/a.md'), false)
  assert.equal(isPublicSharedFilePath(''), false)
})

const editor = (projectId: string | null) => ({ resource: { type: 'file' as const, path: 'notes.md' }, projectId })
const resolveFixture = async (path: string, scope: string | null): Promise<ResolvedWorkspaceFileReference | null> => {
  if ((scope === 'a' && path === '../beta/notes.md') || (!scope && path === 'projects/beta/notes.md')) return { scope: 'project', projectId: 'b', path: 'notes.md' }
  if (scope && path === '../../notes.md') return { scope: 'global', path: 'notes.md' }
  if (path !== 'notes.md') return null
  return scope ? { scope: 'project', projectId: scope, path } : { scope: 'global', path }
}

test('ordinary text ignores the editor; local explicit refs resolve in the chat even with a namesake open elsewhere', async () => {
  const unrelated = editor('b')
  assert.deepEqual(await inspectChatReferences(parseChatFileReferences('你好'), 'a', unrelated, '', assert.fail), { currentResource: undefined, external: [] })
  assert.deepEqual(await inspectChatReferences(parseChatFileReferences('@file notes.md'), 'a', unrelated, '', resolveFixture), { currentResource: undefined, external: [] })
  assert.deepEqual((await inspectChatReferences(parseChatFileReferences('@current'), 'a', editor('a'), '', resolveFixture)).external, [])
})

test('snapshot @current and collect distinct external identities once across /read, @file and @current', async () => {
  const open = editor('b')
  const pending = inspectChatReferences(parseChatFileReferences('/read ../../notes.md\n@CURRENT @file ../beta/notes.md @file notes.md'), 'a', open, '', resolveFixture)
  open.resource.path = 'switched.md'
  open.projectId = 'a'
  assert.deepEqual(await pending, {
    currentResource: { type: 'file', projectId: 'b', path: 'notes.md' },
    external: [{ projectId: 'b', path: 'notes.md', current: true }, { projectId: null, path: 'notes.md', current: false }],
  })
})

test('global and project chats distinguish public files, project files and library papers', async () => {
  const inspect = (text: string, project: string | null, visible: Parameters<typeof inspectChatReferences>[2]) =>
    inspectChatReferences(parseChatFileReferences(text), project, visible, '', resolveFixture)
  assert.deepEqual(await inspect('@current', 'a', editor(null)), {
    currentResource: { type: 'file', path: '../../notes.md' }, external: [{ projectId: null, path: 'notes.md', current: true }],
  })
  assert.deepEqual((await inspect('@file projects/beta/notes.md', null, null)).external, [{ projectId: 'b', path: 'notes.md', current: false }])
  const paper = { type: 'paper' as const, paperId: 'p', title: 'Paper' }
  assert.deepEqual(await inspect('@current', 'a', { resource: paper, projectId: null }), { currentResource: paper, external: [] })
})

test('an open temporary paper needs no confirmation, but is still validated and other external files still prompt', async () => {
  const path = 'temporary-pdfs/x/content.md'
  const temporary = { resource: { type: 'file' as const, path }, projectId: null, temporaryPaper: true }
  const resolvePaper = async (reference: string, scope: string | null) =>
    reference === `../../${path}` && scope === 'a' ? { scope: 'global' as const, path } : resolveFixture(reference, scope)
  const inspect = (text: string, visible = temporary) => inspectChatReferences(parseChatFileReferences(text), 'a', visible, '', resolvePaper)
  assert.deepEqual(await inspect(`@current @file ../../${path}`), { currentResource: { type: 'file', path: `../../${path}` }, external: [] })
  assert.deepEqual((await inspect('@current @file ../beta/notes.md')).external, [{ projectId: 'b', path: 'notes.md', current: false }])
  assert.deepEqual((await inspect('@current', { ...temporary, temporaryPaper: false })).external, [{ projectId: null, path, current: true }])
  await assert.rejects(inspectChatReferences(parseChatFileReferences('@current'), 'a', temporary, '', async () => null), /不存在或不可引用/)
})

test('unavailable current, protected, unresolved and mismatched targets all fail closed', async () => {
  const refs = parseChatFileReferences('@current')
  await assert.rejects(inspectChatReferences(refs, 'a', null, '请选择文件', assert.fail), /请选择文件/)
  await assert.rejects(inspectChatReferences(refs, 'a', { resource: { type: 'file', path: 'papers/x.md' }, projectId: null }, '', assert.fail), /受保护目录/)
  await assert.rejects(inspectChatReferences(parseChatFileReferences('@file ../beta/missing.md'), 'a', null, '', resolveFixture), /不存在或不可引用/)
  await assert.rejects(inspectChatReferences(refs, 'a', editor('b'), '', path => resolveFixture(path, 'a')), /目标已变化/)
})
