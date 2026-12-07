import assert from 'node:assert/strict'
import test from 'node:test'
import { activeRailItem, parseSidebarWidths, sidebarWidthKey, type RailState } from './app-rail'

const base: RailState = {
  routeName: 'home',
  sidebarMode: 'library',
  projectPanel: 'files',
  isProjectWorkspace: false,
  readingPaper: false,
}

test('active rail item follows the visible panel', () => {
  assert.equal(activeRailItem(base), 'library')
  assert.equal(activeRailItem({ ...base, sidebarMode: 'ieee' }), 'library')
  assert.equal(activeRailItem({ ...base, routeName: 'files', sidebarMode: 'files' }), 'files')
  assert.equal(activeRailItem({ ...base, routeName: 'settings', sidebarMode: 'settings' }), 'settings')
  assert.equal(activeRailItem({ ...base, routeName: 'projects', sidebarMode: 'projects' }), 'projects')
  assert.equal(activeRailItem({ ...base, readingPaper: true, sidebarMode: 'files' }), 'notes')
})

test('project workspaces select their file / Git / history panel', () => {
  const project = { ...base, routeName: 'project-workspace', sidebarMode: 'files' as const, isProjectWorkspace: true }
  assert.equal(activeRailItem(project), 'project-files')
  assert.equal(activeRailItem({ ...project, projectPanel: 'git' }), 'project-git')
  assert.equal(activeRailItem({ ...project, routeName: 'project-settings', projectPanel: 'history' }), 'project-history')
})

test('file trees share one sidebar width', () => {
  assert.equal(sidebarWidthKey('project-files'), 'files')
  assert.equal(sidebarWidthKey('files'), 'files')
  assert.equal(sidebarWidthKey('project-git'), 'project-git')
})

test('stored widths ignore malformed values', () => {
  assert.deepEqual(parseSidebarWidths(null), {})
  assert.deepEqual(parseSidebarWidths('nope'), {})
  assert.deepEqual(parseSidebarWidths('[1,2]'), {})
  assert.deepEqual(parseSidebarWidths('{"files":280.4,"git":"x","notes":-3}'), { files: 280 })
})
