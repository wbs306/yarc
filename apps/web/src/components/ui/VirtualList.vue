<script setup lang="ts" generic="T extends { id: string }">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { itemOffsets, visibleRange } from '@/lib/virtual-list'

const props = withDefaults(defineProps<{
  items: T[]
  estimatedHeight?: number
}>(), { estimatedHeight: 220 })
const emit = defineEmits<{ scroll: [event: Event] }>()
const root = ref<HTMLElement>()
const scrollTop = ref(0)
const viewportHeight = ref(900)
const heights = shallowRef(new Map<string, number>())
const keys = computed(() => props.items.map(item => item.id))
const offsets = computed(() => itemOffsets(keys.value, heights.value, props.estimatedHeight))
const range = computed(() => visibleRange(offsets.value, scrollTop.value, viewportHeight.value))
const visible = computed(() => props.items.slice(range.value.start, range.value.end))
let rowObserver: ResizeObserver | undefined
let viewportObserver: ResizeObserver | undefined
let scrollFrame = 0
let lastWidth = 0

const rows = new Map<string, HTMLElement>()
const observeRow = (key: string, element: unknown) => {
  const previous = rows.get(key)
  if (previous === element) return
  if (previous) rowObserver?.unobserve(previous)
  if (element instanceof HTMLElement) {
    rows.set(key, element)
    rowObserver?.observe(element)
  } else rows.delete(key)
}
const onScroll = (event: Event) => {
  emit('scroll', event)
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    scrollTop.value = root.value?.scrollTop ?? 0
  })
}

// A new category/filter starts at the top; returning to a hidden library keeps
// its scroll position because the items and the scroll container are retained.
watch(keys, (next, previous) => {
  if (next.length === previous.length && next.every((key, index) => key === previous[index])) return
  if (root.value) root.value.scrollTop = 0
  scrollTop.value = 0
  const retained = new Map<string, number>()
  for (const key of keys.value) {
    const height = heights.value.get(key)
    if (height !== undefined) retained.set(key, height)
  }
  heights.value = retained
})

onMounted(() => {
  rowObserver = new ResizeObserver(entries => {
    const next = new Map(heights.value)
    let changed = false
    let adjustment = 0
    const anchor = visibleRange(offsets.value, scrollTop.value, 0, 0).start
    const indices = new Map(keys.value.map((key, index) => [key, index]))
    for (const entry of entries) {
      const element = entry.target as HTMLElement
      if (!element.isConnected) { rowObserver?.unobserve(element); continue }
      const key = element.dataset.itemKey
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height
      if (!key || !height || !indices.has(key)) continue
      const previous = next.get(key) ?? props.estimatedHeight
      if (Math.abs(previous - height) < 0.5) continue
      next.set(key, height)
      changed = true
      if (indices.get(key)! < anchor) adjustment += height - previous
    }
    if (changed) {
      heights.value = next
      // Explicit anchoring avoids jumps when an overscan row expands or its
      // estimate is replaced while the reader is farther down the list.
      if (adjustment && root.value) {
        root.value.scrollTop += adjustment
        scrollTop.value = root.value.scrollTop
      }
    }
  })
  root.value?.querySelectorAll('[data-item-key]').forEach(element => rowObserver?.observe(element))
  viewportObserver = new ResizeObserver(entries => {
    const { width, height } = entries[0].contentRect
    if (!width || !height) return // v-show must not invalidate cached measurements
    viewportHeight.value = height
    // Chrome may dispatch a zero-position scroll while v-show hides this root,
    // then restore its real position without a scroll event when shown again.
    scrollTop.value = root.value?.scrollTop ?? 0
    if (lastWidth && Math.abs(lastWidth - width) > 1) heights.value = new Map()
    lastWidth = width
  })
  if (root.value) viewportObserver.observe(root.value)
})

onBeforeUnmount(() => {
  cancelAnimationFrame(scrollFrame)
  rowObserver?.disconnect()
  viewportObserver?.disconnect()
})
</script>

<template>
  <div ref="root" class="virtual-list" @scroll.passive="onScroll">
    <div :style="{ height: range.before + 'px' }" aria-hidden="true" />
    <div v-for="item in visible" :key="item.id" :ref="element => observeRow(item.id, element)" :data-item-key="item.id" class="virtual-list-item">
      <slot :item="item" />
    </div>
    <div :style="{ height: range.after + 'px' }" aria-hidden="true" />
    <slot name="footer" />
  </div>
</template>

<style scoped>
.virtual-list { overflow-y: auto; overflow-anchor: none; }
.virtual-list-item { display: flow-root; }
</style>
