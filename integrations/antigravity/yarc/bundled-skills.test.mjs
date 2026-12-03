import assert from 'node:assert/strict'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'

const skillsRoot = new URL('./skills/', import.meta.url)
const expected = {
  'idea-propose': ['references/must_read_paper.md'],
  'np-hard-definition': [],
  'paper-summary': ['references/tag_taxonomy.yaml'],
}

const readSkill = name => readFile(new URL(`${name}/SKILL.md`, skillsRoot), 'utf8')

test('the three skills are discoverable in the plugin and include their local references', async () => {
  const entries = await readdir(skillsRoot, { withFileTypes: true })
  assert.deepEqual(entries.map(entry => entry.name).sort(), Object.keys(expected).sort())
  for (const entry of entries) {
    assert.ok(entry.isDirectory(), `${entry.name} must be bundled, not symlinked`)
    const skillUrl = new URL(`${entry.name}/`, skillsRoot)
    assert.ok((await lstat(new URL('SKILL.md', skillUrl))).isFile())
    const markdown = await readSkill(entry.name)
    const frontmatter = markdown.match(/^---\n([\s\S]+?)\n---\n/)?.[1]
    assert.ok(frontmatter, `Missing frontmatter in ${entry.name}`)
    assert.equal(frontmatter.match(/^name: ([a-z0-9-]+)$/m)?.[1], entry.name)
    const description = frontmatter.match(/^description: (\S.*)$/m)?.[1]
    assert.ok(description && description.length <= 1024, `Invalid description in ${entry.name}`)
    const references = [...markdown.matchAll(/\]\((references\/[^)\s]+)\)/g)].map(match => match[1])
    assert.deepEqual(references, expected[entry.name])
    for (const reference of references) {
      const url = new URL(reference, skillUrl)
      assert.ok(url.href.startsWith(new URL('references/', skillUrl).href))
      assert.ok((await lstat(url)).isFile(), `Missing bundled reference: ${url.pathname}`)
    }
  }
})

test('the research workflows use bundled skills and tools available through MCP', async () => {
  const schema = JSON.parse(await readFile(new URL('./library-tools.json', import.meta.url), 'utf8'))
  const tools = new Set(schema.map(tool => tool.name))
  for (const name of ['paper-summary', 'idea-propose']) {
    const markdown = await readSkill(name)
    const toolNames = new Set([...markdown.matchAll(/`(yarc_[a-z_]+)`/g)].map(match => match[1]))
    assert.deepEqual([...toolNames].sort(), ['yarc_notes', 'yarc_papers', 'yarc_search_papers'])
    for (const toolName of toolNames) assert.ok(tools.has(toolName), `${toolName} is not exposed by MCP`)
    assert.match(markdown, /`np-hard-definition`/)
    assert.doesNotMatch(markdown, /compatibility: pi|\.pi\/agent\/|local_literature_lookup/)
  }
})
