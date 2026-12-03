import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createCitationSync, extractFinalCitations } from './scripts/citation-sync.mjs'

const conversationId = '1c492938-8779-486f-ae1e-7a984a57c91f'
const otherId = '162c46a7-0401-4ba8-bd50-a3fc2cbcc621'
const a = { title: 'A', reference: 'paper://arxiv/1706.03762' }
const b = { title: 'B', reference: 'paper://arxiv/1801.00001' }
const c = { title: 'C', reference: 'paper://arxiv/1901.00002' }
const markdown = ({ title, reference }) => `[${title}](${reference})`
const row = (type, content, extra) => ({ type, content, ...extra })
const log = (...rows) => rows.map(entry => JSON.stringify(entry)).join('\n') + '\n'

function transcript(question) {
  return log(
    row('USER_INPUT', 'Older question'), row('PLANNER_RESPONSE', markdown(b)),
    row('USER_INPUT', `<user_request>\n${question}\n</user_request>`),
    row('PLANNER_RESPONSE', markdown(b), { tool_calls: [{ name: 'yarc_search_papers' }] }),
    row('TOOL_RESULT', `Internal fixture ${markdown(b)}`),
    row('PLANNER_RESPONSE', `${markdown(c)} and ${markdown(a)} and ${markdown(c)}`, { thinking: `Private fixture ${markdown(b)}` }),
  )
}

test('selects only the final visible response of the matching turn and clears uncited turns', () => {
  assert.deepEqual(extractFinalCitations(transcript('Question'), 'Question'), [c, a])
  assert.equal(extractFinalCitations(transcript('Old question'), 'New question'), null)
  assert.equal(extractFinalCitations(transcript('Question') + '{"incomplete"', 'Question'), null)
  assert.equal(extractFinalCitations(log(row('USER_INPUT', 'Question'), row('PLANNER_RESPONSE', markdown(b), { tool_calls: [{}] })), 'Question'), null)
  assert.deepEqual(extractFinalCitations(log(row('USER_INPUT', 'Question'), row('PLANNER_RESPONSE', 'No citations.')), 'Question'), [])
})

test('Stop extracts citations from ordinary prompts automatically and separates conversations and workspaces', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-agy-hook-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'research')
  const otherWorkspace = join(root, 'other-project')
  const pluginRoot = join(workspace, '.agents', 'plugins', 'yarc')
  const cacheDir = join(root, '.cache', 'yarc-antigravity-citations')
  const transcriptRoot = join(root, '.gemini', 'antigravity', 'brain')
  let clockOffset = 0
  const sync = createCitationSync({ cacheDir, transcriptRoot, pluginRoot, now: () => Date.now() + clockOffset })
  const transcriptPath = join(transcriptRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  const otherPath = join(transcriptRoot, otherId, '.system_generated', 'logs', 'transcript.jsonl')
  for (const path of [dirname(transcriptPath), dirname(otherPath), pluginRoot, otherWorkspace]) await mkdir(path, { recursive: true })
  const payload = { conversationId, transcriptPath, lastUserInput: 'Question', workspacePaths: [workspace], fullyIdle: true, terminationReason: 'model_stop' }
  await writeFile(transcriptPath, transcript('Question'))
  await writeFile(otherPath, log(row('USER_INPUT', 'Another conversation'), row('PLANNER_RESPONSE', markdown(b))))
  await sync.capture({ ...payload, workspacePaths: [otherWorkspace] })
  assert.deepEqual(await sync.list(), { sessions: [] })

  const hook = spawnSync(process.execPath, [fileURLToPath(new URL('./scripts/citation-stop-hook.mjs', import.meta.url))], {
    cwd: pluginRoot, input: JSON.stringify(payload), env: { HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 4000,
  })
  assert.equal(hook.status, 0, hook.stderr)
  assert.deepEqual(JSON.parse(hook.stdout), { decision: 'allow' })
  const first = await sync.read(conversationId)
  assert.deepEqual(first.citations, [c, a])
  const session = (await sync.list()).sessions[0]
  assert.deepEqual(session, { id: conversationId, workspace: 'research', updatedAt: first.updatedAt })
  await sync.capture(payload)
  assert.deepEqual(await sync.read(conversationId), first)
  const scope = createHash('sha256').update(await realpath(workspace)).digest('hex')
  const cached = await readFile(join(cacheDir, 'automatic', scope, `${conversationId}.json`), 'utf8')
  assert.doesNotMatch(cached, /Internal fixture|Private fixture|Question/)

  // Background work does not replace an already completed answer.
  await sync.capture({ ...payload, fullyIdle: false, lastUserInput: 'New question' })
  assert.deepEqual(await sync.read(conversationId), first)
  await sync.capture({ ...payload, conversationId: otherId, transcriptPath: otherPath, lastUserInput: 'Another conversation' })
  assert.deepEqual((await sync.read(otherId)).citations, [b])
  assert.deepEqual(await sync.read(conversationId), first)
  assert.equal((await sync.list()).sessions.length, 2)
  const otherScope = createCitationSync({ cacheDir, transcriptRoot, pluginRoot: join(otherWorkspace, '.agents', 'plugins', 'yarc') })
  assert.equal((await otherScope.read(otherId)).status, 'missing')

  await writeFile(transcriptPath, log(row('USER_INPUT', 'Next question'), row('PLANNER_RESPONSE', 'No citations here.')))
  await sync.capture({ ...payload, lastUserInput: 'Next question' })
  assert.equal((await sync.read(conversationId)).status, 'ready')
  assert.deepEqual((await sync.read(conversationId)).citations, [])

  // A Stop event cannot ask the hook to read a different conversation's log.
  await sync.capture({ ...payload, transcriptPath: otherPath, lastUserInput: 'Another conversation' })
  assert.equal((await sync.read(conversationId)).status, 'unavailable')
  clockOffset = 25 * 60 * 60_000
  assert.deepEqual(await sync.list(), { sessions: [] })
  assert.equal((await sync.read(otherId)).status, 'missing')
})

test('direct history reads only the selected log, pages by final replies, and works without a Stop event', async t => {
  const root = await mkdtemp(join(tmpdir(), 'yarc-agy-history-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createCitationSync({ cacheDir: join(root, 'cache'), transcriptRoot: root })
  const path = join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  const other = join(root, otherId, '.system_generated', 'logs', 'transcript.jsonl')
  await Promise.all([mkdir(dirname(path), { recursive: true }), mkdir(dirname(other), { recursive: true })])
  const entries = []
  for (let i = 1; i <= 10; i++) {
    entries.push(row('USER_INPUT', `题目 ${i}`), row('PLANNER_RESPONSE', markdown(b), { tool_calls: [{}] }))
    entries.push(row('TOOL_RESULT', '字'.repeat(25000) + markdown(b)), row('PLANNER_RESPONSE', i === 10 ? 'No references.' : `${markdown(a)} ${markdown(c)} ${markdown(a)}`))
  }
  const raw = log(...entries, row('USER_INPUT', 'An unfinished turn'), row('PLANNER_RESPONSE', markdown(b), { tool_calls: [{}] })).replaceAll('\n', '\r\n')
  assert.ok(Buffer.byteLength(raw) > 512 * 1024)
  await writeFile(path, raw + '{"partiallyWritten"')
  await writeFile(other, log(row('USER_INPUT', 'Another conversation'), row('PLANNER_RESPONSE', markdown(b))))
  assert.deepEqual(await store.list(), { sessions: [] })

  const newest = await store.history(conversationId)
  assert.equal(newest.status, 'ready')
  assert.equal(newest.total, 10)
  assert.deepEqual(newest.groups[0], { replyNumber: 10, citations: [] })
  assert.deepEqual(newest.groups[1], { replyNumber: 9, citations: [a, c] })
  assert.equal(newest.nextOffset, 8)
  assert.doesNotMatch(JSON.stringify(newest), /题目|unfinished|字/)
  assert.deepEqual(await store.history(conversationId, { revision: newest.revision }), { status: 'unchanged' })
  const older = await store.history(conversationId, { revision: newest.revision, offset: newest.nextOffset })
  assert.deepEqual(older.groups, [{ replyNumber: 2, citations: [a, c] }, { replyNumber: 1, citations: [a, c] }])
  assert.equal(older.nextOffset, null)
  assert.deepEqual((await store.history(otherId)).groups, [{ replyNumber: 1, citations: [b] }])
  assert.deepEqual(await store.history('../transcript.jsonl'), { status: 'missing' })

  await appendFile(path, '\n' + log(row('USER_INPUT', 'One newer turn'), row('PLANNER_RESPONSE', markdown(c))))
  assert.deepEqual(await store.history(conversationId, { revision: newest.revision, offset: newest.nextOffset }), { status: 'changed' })
  const refreshed = await store.history(conversationId, { revision: newest.revision })
  assert.equal(refreshed.total, 11)
  assert.deepEqual(refreshed.groups[0], { replyNumber: 11, citations: [c] })

  const alias = join(root, 'b042c37c-33f0-4dcc-b8bf-b6b7a6c66a01', '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(alias), { recursive: true })
  if (process.platform !== 'win32') {
    await symlink(other, alias)
    assert.deepEqual(await store.history('b042c37c-33f0-4dcc-b8bf-b6b7a6c66a01'), { status: 'missing' })
  }
})
