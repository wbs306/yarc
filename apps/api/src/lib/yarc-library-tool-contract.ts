import { Compile } from 'typebox/compile'
import catalog from '../../../../integrations/antigravity/yarc/library-tools.json' with { type: 'json' }

export type YarcToolName = 'yarc_search_papers' | 'yarc_papers' | 'yarc_categories' | 'yarc_notes'

// The same JSON documents are also shipped as the standalone MCP input schemas.
const definition = (name: YarcToolName) => {
  const entry = catalog.find(tool => tool.name === name)
  if (!entry) throw new Error(`Missing YARC tool definition: ${name}`)
  return { name, label: entry.label, description: entry.description, parameters: entry.inputSchema }
}

export const yarcToolDefinitions = {
  yarc_search_papers: definition('yarc_search_papers'),
  yarc_papers: definition('yarc_papers'),
  yarc_categories: definition('yarc_categories'),
  yarc_notes: definition('yarc_notes'),
}

export const isYarcToolName = (name: string): name is YarcToolName => Object.hasOwn(yarcToolDefinitions, name)

const validators = {
  yarc_search_papers: Compile(yarcToolDefinitions.yarc_search_papers.parameters),
  yarc_papers: Compile(yarcToolDefinitions.yarc_papers.parameters),
  yarc_categories: Compile(yarcToolDefinitions.yarc_categories.parameters),
  yarc_notes: Compile(yarcToolDefinitions.yarc_notes.parameters),
}

export function checkYarcToolArguments(name: YarcToolName, args: Record<string, unknown>) {
  // Top-level arguments must be documented. Search paper objects remain open
  // records so callers can pass back provider results without rewriting them.
  const { properties } = yarcToolDefinitions[name].parameters
  return Object.keys(args).every(key => Object.hasOwn(properties, key)) && validators[name].Check(args)
}
