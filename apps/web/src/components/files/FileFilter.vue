<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { rankFuzzyPaths } from '@/lib/fuzzy-path'
import type { QuickOpenItem } from './QuickOpen.vue'

// Filter box for the file panel: while it has text, the panel lists fuzzy
// matches from the workspace file index (not just the expanded part of the
// tree) instead of the tree itself.
const props = defineProps<{
  files: QuickOpenItem[]
  recent: QuickOpenItem[]
  loading?: boolean
  selectedPath?: string
}>()

const query = defineModel<string>('query', { default: '' })

const emit = defineEmits<{
  /** The field gained focus; load or refresh the file index. */
  activate: []
  select: [item: QuickOpenItem]
}>()

const MAX_RESULTS = 80
const input = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const activeIndex = ref(0)

type Result = QuickOpenItem & { positions: Set<number> }

const results = computed<Result[]>(() => {
  const needle = query.value.trim()
  if (!needle) return []
  return rankFuzzyPaths(needle, [...props.recent, ...props.files], MAX_RESULTS)
    .map(({ item, positions }) => ({ ...item, positions: new Set(positions) }))
})

watch(results, () => { activeIndex.value = 0 })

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

const directoryOf = (item: QuickOpenItem) => {
  const slash = item.path.lastIndexOf('/')
  return slash > 0 ? item.path.slice(0, slash) : ''
}

const move = (delta: number) => {
  const count = results.value.length
  if (!count) return
  activeIndex.value = (activeIndex.value + delta + count) % count
  void nextTick(() => list.value?.querySelector<HTMLElement>('.file-filter-item.active')?.scrollIntoView({ block: 'nearest' }))
}

const choose = (index = activeIndex.value) => {
  const item = results.value[index]
  if (item) emit('select', item)
}

const onKeydown = (event: KeyboardEvent) => {
  if (event.isComposing) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    move(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    move(-1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    choose()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    query.value = ''
    input.value?.blur()
  }
}

defineExpose({ focus: () => input.value?.focus() })
</script>

<template>
  <div class="file-filter">
    <label class="file-filter-field">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
      </svg>
      <input
        ref="input"
        v-model="query"
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="筛选文件…"
        aria-label="筛选文件"
        @focus="emit('activate')"
        @keydown="onKeydown"
      >
      <button v-if="query" type="button" class="file-filter-clear" title="清除筛选 (Esc)" aria-label="清除筛选" @click="query = ''">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
      </button>
    </label>
    <div v-if="query.trim()" ref="list" class="file-filter-results" role="listbox" aria-label="筛选结果">
      <button
        v-for="(item, index) in results"
        :key="item.key"
        type="button"
        class="file-filter-item"
        :class="{ active: index === activeIndex, current: item.path === selectedPath && !item.scope }"
        role="option"
        :aria-selected="index === activeIndex"
        :title="item.scope ? `${item.scope} · ${item.path}` : item.path"
        @mousemove="activeIndex = index"
        @click="choose(index)"
      >
        <span class="file-filter-name">
          <template v-for="(segment, i) in nameSegments(item)" :key="i">
            <mark v-if="segment.hit">{{ segment.text }}</mark>
            <template v-else>{{ segment.text }}</template>
          </template>
        </span>
        <span class="file-filter-dir">{{ item.scope ? `${item.scope} · ` : '' }}{{ directoryOf(item) }}</span>
      </button>
      <div v-if="!results.length" class="file-filter-empty">{{ loading ? '正在加载文件列表…' : '没有匹配的文件' }}</div>
    </div>
  </div>
</template>

<style scoped>
.file-filter { display: flex; flex-direction: column; min-width: 0; }
.file-filter-field {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  margin: 0 6px 6px;
  padding: 0 6px 0 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-bg) 55%, transparent);
  color: var(--color-text-muted);
  transition: border-color var(--transition), box-shadow var(--transition);
}
.file-filter-field:focus-within {
  border-color: rgba(var(--color-primary-rgb), 0.55);
  box-shadow: 0 0 0 3px rgba(var(--color-primary-rgb), 0.1);
}
.file-filter-field input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--color-text);
  font: inherit;
  font-size: 12.5px;
}
.file-filter-clear {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
}
.file-filter-clear:hover { background: var(--color-bg-muted); color: var(--color-text); }
.file-filter-results {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 0 2px;
  animation: file-filter-in 140ms ease-out;
}
@keyframes file-filter-in {
  from { opacity: 0; transform: translateY(-3px); }
  to { opacity: 1; transform: none; }
}
.file-filter-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  margin: 0 4px;
  padding: 4px 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
}
.file-filter-item.active { background: var(--color-bg-muted); color: var(--color-text); }
.file-filter-item.current .file-filter-name { color: var(--color-primary); }
.file-filter-name {
  max-width: 100%;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-filter-name mark { background: none; color: var(--color-primary); font-weight: 650; }
.file-filter-dir {
  max-width: 100%;
  overflow: hidden;
  color: var(--color-text-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-filter-empty { padding: 10px 12px; color: var(--color-text-muted); font-size: 12.5px; }
</style>
