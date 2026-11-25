import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRenderer, h, markRaw, nextTick, type Component } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

class Element {
  children: Element[] = []
  parent: Element | null = null
  dataset: Record<string, string> = {}
  style = {}
  scrollTop = 0
  isConnected = true
  onScroll?: (event: Event) => void
  constructor(public type: string, public text = '') { markRaw(this) }
  querySelectorAll(): Element[] {
    return this.children.flatMap(child => [...(child.dataset.itemKey ? [child] : []), ...child.querySelectorAll()])
  }
}

async function loadList(t: { after: (fn: () => Promise<void>) => void }): Promise<Component> {
  const filename = new URL('./VirtualList.vue', import.meta.url)
  const source = (await readFile(filename, 'utf8')).replace("'@/lib/virtual-list'", JSON.stringify(new URL('../../lib/virtual-list.ts', import.meta.url).href))
  const { descriptor } = parse(source, { filename: filename.pathname })
  const script = compileScript(descriptor, { id: 'virtual-list-test', inlineTemplate: true })
  const content = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/from (["'])vue\1/g, `from ${JSON.stringify(import.meta.resolve('vue'))}`)
  const directory = await mkdtemp(join(tmpdir(), 'yarc-virtual-list-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const output = join(directory, 'list.mjs')
  await writeFile(output, content)
  return (await import(pathToFileURL(output).href)).default
}

test('a retained list resynchronizes the browser-restored scroll position after hiding or resizing', async t => {
  let unmount = () => {}
  const restore: (() => void)[] = []
  t.after(() => { unmount(); restore.forEach(callback => callback()) })
  const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = []
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  const globals = {
    HTMLElement: Element,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
    ResizeObserver: class {
      targets = new Set<Element>()
      constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }) }
      observe(element: Element) { this.targets.add(element) }
      unobserve(element: Element) { this.targets.delete(element) }
      disconnect() { this.targets.clear() }
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restore.push(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const component = await loadList(t)
  const renderer = createRenderer<Element, Element>({
    patchProp(element, key, _, value) {
      if (key === 'data-item-key') element.dataset.itemKey = value
      if (key === 'onScrollPassive') element.onScroll = value
    },
    createElement: type => new Element(type),
    createText: text => new Element('#text', text),
    createComment: text => new Element('#comment', text),
    setText: (element, text) => { element.text = text },
    setElementText: (element, text) => { element.text = text; element.children = [] },
    parentNode: element => element.parent,
    nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] || null,
    insert(element, parent, anchor) {
      if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1)
      element.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      if (index < 0) parent.children.push(element)
      else parent.children.splice(index, 0, element)
    },
    remove(element) {
      if (element.parent) element.parent.children.splice(element.parent.children.indexOf(element), 1)
      element.parent = null
      element.isConnected = false
    },
  })
  const root = new Element('root')
  const app = renderer.createApp({
    setup: () => () => h(component, {
      items: Array.from({ length: 500 }, (_, index) => ({ id: String(index) })),
    }),
  })
  app.mount(root)
  unmount = () => app.unmount()
  const list = root.children[0]
  const viewport = observers.find(observer => observer.targets.has(list))!
  const resize = async (width: number, height: number) => {
    viewport.callback([{ contentRect: { width, height } }] as ResizeObserverEntry[], {} as ResizeObserver)
    await nextTick()
  }
  const scroll = async (top: number) => {
    list.scrollTop = top
    list.onScroll!(new Event('scroll'))
    for (const [id, callback] of frames) { frames.delete(id); callback(0) }
    await nextTick()
  }
  const rendered = () => list.querySelectorAll().map(element => Number(element.dataset.itemKey))
  assert.ok(rendered().length < 10)
  await resize(900, 800)
  await scroll(14_000)
  const beforeHide = rendered()
  assert.ok(beforeHide[0] > 50)
  await resize(0, 0)
  await scroll(0) // A browser scroll event can occur during display:none.
  list.scrollTop = 14_000 // Chrome restores this without another scroll event.
  await resize(900, 800)
  assert.deepEqual(rendered(), beforeHide)
  await resize(700, 600)
  assert.ok(rendered()[0] > 50)
  assert.ok(rendered().length < 10)
})
