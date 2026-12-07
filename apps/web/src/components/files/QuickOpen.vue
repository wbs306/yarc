<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { rankFuzzyPaths } from '@/lib/fuzzy-path'

export interface QuickOpenItem {
  key: string
  path: string
  name: string
  /** Workspace label for files outside the current workspace. */
  scope?: string
  recent?: boolean
}

export type QuickOpenMode = 'files' | 'papers'

const props = defineProps<{
  open: boolean
  recent: QuickOpenItem[]
  files: QuickOpenItem[]
  loading?: boolean
  scopeLabel?: string
  /** Offer the paper search (provided through the `papers` slot). */
  papersEnabled?: boolean
}>()

/** Files by default; "?" at the start of the query or Ctrl+K switches to papers. */
const mode = defineModel<QuickOpenMode>('mode', { default: 'files' })

const emit = defineEmits<{
  close: []
  select: [item: QuickOpenItem]
  /** Switched to papers by typing "?": carry over what followed it. */
  paperQuery: [text: string]
}>()

const PAPER_PREFIX = '?'
const showPapers = computed(() => !!props.papersEnabled && mode.value === 'papers')

const MAX_RESULTS = 60
const query = ref('')
const activeIndex = ref(0)
const input = ref<HTMLInputElement>()
const list = ref<HTMLElement>()

type Result = QuickOpenItem & { positions: Set<number> }

const results = computed<Result[]>(() => {
  const needle = query.value.trim()
  if (!needle) return props.recent.slice(0, 20).map(item => ({ ...item, positions: new Set<number>() }))

  return rankFuzzyPaths(needle, [...props.recent, ...props.files], MAX_RESULTS)
    .map(({ item, positions }) => ({ ...item, positions: new Set(positions) }))
})

const fileCount = computed(() => props.files.length)

// Split the file name into matched / unmatched runs for highlighting.
const nameSegments = (item: Result) => {
  const offset = item.path.length - item.name.length
  const segments: Array<{ text: string; hit: boolean }> = []
  for (let i = 0; i < item.name.length; i++) {
    const hit = item.positions.has(offset + i)
    const last = segments[segments.length - 1]
    if (last && last.hit === hit) last.text += item.name[i]
    else segments.push({ text: item.name[i], hit })
  }
  return segments
}

const directoryOf = (item: Result) => {
  const slash = item.path.lastIndexOf('/')
  return slash > 0 ? item.path.slice(0, slash) : ''
}

const extensionClass = (name: string) => {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  if (['md', 'markdown'].includes(ext)) return 'ext-md'
  if (['tex', 'bib', 'sty', 'cls'].includes(ext)) return 'ext-tex'
  if (['py', 'ts', 'js', 'vue', 'json', 'yaml', 'yml', 'sh'].includes(ext)) return 'ext-code'
  if (['pdf'].includes(ext)) return 'ext-pdf'
  return 'ext-other'
}

watch(() => props.open, async (open) => {
  if (!open) return
  query.value = ''
  activeIndex.value = 0
  await nextTick()
  if (!showPapers.value) input.value?.focus()
})

watch(mode, async (value) => {
  if (value !== 'files' || !props.open) return
  await nextTick()
  input.value?.focus()
})

// "?" (also the full-width "？") switches to the paper search.
watch(query, (value) => {
  if (!props.papersEnabled) return
  const first = value.charAt(0)
  if (first !== PAPER_PREFIX && first !== '？') return
  const rest = value.slice(1).trimStart()
  query.value = ''
  mode.value = 'papers'
  emit('paperQuery', rest)
})

watch(results, () => {
  activeIndex.value = 0
})

const scrollActiveIntoView = () => {
  void nextTick(() => {
    list.value?.querySelector<HTMLElement>('.quick-open-item.active')?.scrollIntoView({ block: 'nearest' })
  })
}

const move = (delta: number) => {
  const count = results.value.length
  if (!count) return
  activeIndex.value = (activeIndex.value + delta + count) % count
  scrollActiveIntoView()
}

const choose = (index = activeIndex.value) => {
  const item = results.value[index]
  if (item) emit('select', item)
}

const onKeydown = (event: KeyboardEvent) => {
  if (event.isComposing) return
  if (event.key === 'ArrowDown' || (event.key === 'n' && event.ctrlKey)) {
    event.preventDefault()
    move(1)
  } else if (event.key === 'ArrowUp' || (event.key === 'p' && event.ctrlKey)) {
    event.preventDefault()
    move(-1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    choose()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="quick-open">
      <!-- v-show: the paper search keeps its results while the palette is closed. -->
      <div v-show="open" class="quick-open-overlay" @mousedown.self="emit('close')">
        <div
          class="quick-open"
          :class="{ 'is-papers': showPapers }"
          role="dialog"
          :aria-label="showPapers ? '搜索论文' : '快速打开文件'"
          @keydown.esc="emit('close')"
        >
          <div v-if="papersEnabled" class="quick-open-modes" role="tablist" aria-label="搜索范围">
            <button
              type="button"
              role="tab"
              class="quick-open-mode"
              :class="{ active: !showPapers }"
              :aria-selected="!showPapers"
              @mousedown.prevent
              @click="mode = 'files'"
            >文件<kbd>Ctrl+P</kbd></button>
            <button
              type="button"
              role="tab"
              class="quick-open-mode"
              :class="{ active: showPapers }"
              :aria-selected="showPapers"
              @mousedown.prevent
              @click="mode = 'papers'"
            >论文<kbd>Ctrl+K</kbd><kbd>?</kbd></button>
          </div>
          <template v-if="!showPapers">
          <div class="quick-open-field">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              ref="input"
              v-model="query"
              type="text"
              spellcheck="false"
              autocomplete="off"
              :placeholder="(scopeLabel ? `在「${scopeLabel}」中按名称查找文件` : '按名称查找文件') + (papersEnabled ? '；输入 ? 搜索论文' : '')"
              aria-label="查找文件"
              aria-controls="quick-open-list"
              @keydown="onKeydown"
            >
            <span v-if="loading" class="quick-open-spinner" aria-label="正在加载文件列表" />
          </div>
          <div id="quick-open-list" ref="list" class="quick-open-list" role="listbox">
            <div v-if="!query.trim() && results.length" class="quick-open-section">最近打开</div>
            <button
              v-for="(item, index) in results"
              :key="item.key"
              type="button"
              class="quick-open-item"
              :class="{ active: index === activeIndex }"
              role="option"
              :aria-selected="index === activeIndex"
              @mousemove="activeIndex = index"
              @mousedown.prevent="choose(index)"
            >
              <span class="quick-open-icon" :class="extensionClass(item.name)" aria-hidden="true" />
              <span class="quick-open-name">
                <template v-for="(segment, i) in nameSegments(item)" :key="i">
                  <mark v-if="segment.hit">{{ segment.text }}</mark>
                  <template v-else>{{ segment.text }}</template>
                </template>
              </span>
              <span class="quick-open-dir">{{ directoryOf(item) }}</span>
              <span v-if="item.scope" class="quick-open-scope">{{ item.scope }}</span>
              <span v-else-if="item.recent && query.trim()" class="quick-open-scope">最近</span>
            </button>
            <div v-if="!results.length" class="quick-open-empty">
              {{ loading ? '正在加载文件列表…' : query.trim() ? '没有匹配的文件' : '还没有最近打开的文件，输入名称开始查找' }}
            </div>
          </div>
          <footer class="quick-open-footer">
            <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
            <span><kbd>Enter</kbd> 打开</span>
            <span><kbd>Esc</kbd> 关闭</span>
            <span class="quick-open-spacer" />
            <span v-if="papersEnabled"><kbd>?</kbd> 搜索论文</span>
            <span v-if="fileCount">{{ fileCount }} 个文件</span>
          </footer>
          </template>
          <div v-if="papersEnabled" v-show="showPapers" class="quick-open-papers">
            <slot name="papers" />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.quick-open-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: max(56px, 11vh) 16px 16px;
  background: rgba(15, 23, 42, 0.08);
}
.quick-open {
  display: flex;
  flex-direction: column;
  width: min(640px, 100%);
  max-height: min(560px, 72vh);
  /* The paper search needs room for filters and result cards. */
  transition: width 220ms cubic-bezier(0.2, 0.8, 0.2, 1), max-height 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  border-radius: 14px;
  background: rgba(var(--color-bg-card-rgb), 0.86);
  backdrop-filter: blur(20px) saturate(1.25);
  -webkit-backdrop-filter: blur(20px) saturate(1.25);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22), 0 2px 8px rgba(15, 23, 42, 0.08);
}
.quick-open.is-papers {
  width: min(880px, 100%);
  max-height: min(820px, 84vh);
}
.quick-open-modes {
  display: flex;
  gap: 4px;
  padding: 8px 10px 0;
}
.quick-open-mode {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}
.quick-open-mode:hover { background: var(--color-bg-muted); color: var(--color-text); }
.quick-open-mode.active { background: rgba(var(--color-primary-rgb), 0.12); color: var(--color-primary); font-weight: 600; }
.quick-open-mode kbd {
  padding: 0 4px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  font-family: inherit;
  font-size: 10px;
  font-weight: 400;
  color: var(--color-text-muted);
}
.quick-open-papers {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  animation: quick-open-papers-in 160ms ease-out;
}
@keyframes quick-open-papers-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}
.quick-open-field {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  color: var(--color-text-muted);
}
.quick-open-field input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-text);
  font: inherit;
  font-size: 15px;
}
.quick-open-field input::placeholder { color: var(--color-text-muted); }
.quick-open-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(var(--color-primary-rgb), 0.2);
  border-top-color: var(--color-primary);
  border-radius: 50%;
  animation: quick-open-spin 0.8s linear infinite;
}
@keyframes quick-open-spin { to { transform: rotate(360deg); } }
.quick-open-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}
.quick-open-section {
  padding: 6px 10px 4px;
  color: var(--color-text-muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.quick-open-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.quick-open-item.active { background: rgba(var(--color-primary-rgb), 0.12); }
.quick-open-icon {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 3px;
  background: var(--color-text-muted);
}
.quick-open-icon.ext-md { background: #3b82f6; }
.quick-open-icon.ext-tex { background: #0f766e; }
.quick-open-icon.ext-code { background: #a855f7; }
.quick-open-icon.ext-pdf { background: #ef4444; }
.quick-open-name {
  flex-shrink: 0;
  max-width: 55%;
  overflow: hidden;
  font-size: 13.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.quick-open-name mark {
  background: transparent;
  color: var(--color-primary);
  font-weight: 700;
}
.quick-open-dir {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.quick-open-scope {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-bg-muted);
  color: var(--color-text-secondary);
  font-size: 11px;
}
.quick-open-empty {
  padding: 22px 12px;
  color: var(--color-text-muted);
  font-size: 13px;
  text-align: center;
}
.quick-open-footer {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 7px 14px;
  border-top: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  color: var(--color-text-muted);
  font-size: 11.5px;
}
.quick-open-spacer { flex: 1; }
.quick-open-footer kbd {
  margin-right: 3px;
  padding: 0 5px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: rgba(var(--color-bg-card-rgb), 0.7);
  font-family: inherit;
  font-size: 10.5px;
}
.quick-open-enter-active,
.quick-open-leave-active { transition: opacity 140ms ease; }
.quick-open-enter-active .quick-open,
.quick-open-leave-active .quick-open { transition: transform 160ms cubic-bezier(0.2, 0.8, 0.3, 1), opacity 140ms ease; }
.quick-open-enter-from,
.quick-open-leave-to { opacity: 0; }
.quick-open-enter-from .quick-open,
.quick-open-leave-to .quick-open { opacity: 0; transform: translateY(-8px) scale(0.98); }
@media (prefers-reduced-motion: reduce) {
  .quick-open-enter-active,
  .quick-open-leave-active,
  .quick-open-enter-active .quick-open,
  .quick-open-leave-active .quick-open { transition: none; }
}
</style>
