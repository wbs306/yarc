<script lang="ts">
// Stroke icons (24×24) for the global rail.
const RAIL_ICONS = {
  library: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
  notes: ['M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z', 'M14 3v6h6', 'M8 13h8', 'M8 17h5'],
  files: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  projects: ['M12 2 2 7l10 5 10-5-10-5Z', 'm2 17 10 5 10-5', 'm2 12 10 5 10-5'],
  tree: ['M13 4h7v5h-7z', 'M13 15h7v5h-7z', 'M4 3v13a2 2 0 0 0 2 2h7', 'M4 6.5h9'],
  git: ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'],
  history: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5', 'M12 7v5l4 2'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'm20 20-3.5-3.5'],
  chat: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  moon: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'],
  sun: ['M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z', 'M12 1v2', 'M12 21v2', 'm4.22 4.22 1.42 1.42', 'm18.36 18.36 1.42 1.42', 'M1 12h2', 'M21 12h2', 'm4.22 19.78 1.42-1.42', 'm18.36 5.64 1.42-1.42'],
  settings: [
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
} as const

export type AppRailIcon = keyof typeof RAIL_ICONS

export interface AppRailItem {
  id: string
  label: string
  icon: AppRailIcon
  /** main: views; sub: panels of the current project; bottom: pinned to the end. */
  group: 'main' | 'sub' | 'bottom'
  title?: string
  /** One-shot command (e.g. quick open); never shown as active. */
  action?: boolean
  /** On/off command (e.g. the chat panel): highlighted while on. */
  pressed?: boolean
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps<{
  items: AppRailItem[]
  active: string
  panelOpen: boolean
  subLabel?: string
  /** Show the YARC mark at the top (the top bar is folded into the rail). */
  brand?: boolean
}>()

const emit = defineEmits<{ select: [id: string]; brand: [] }>()

const groups = computed(() => ({
  main: props.items.filter(item => item.group === 'main'),
  sub: props.items.filter(item => item.group === 'sub'),
  bottom: props.items.filter(item => item.group === 'bottom'),
}))

const isActive = (item: AppRailItem) => !item.action && item.pressed === undefined && item.id === props.active
const titleFor = (item: AppRailItem) => {
  const base = item.title || item.label
  if (!isActive(item)) return base
  return props.panelOpen ? `${base}（再次点击收起侧栏，Ctrl+B）` : `${base}（点击展开侧栏，Ctrl+B）`
}

// One indicator bar glides to the active item instead of each button
// drawing its own.
const nav = ref<HTMLElement>()
const buttons = new Map<string, HTMLElement>()
const setButton = (id: string) => (el: unknown) => {
  if (el instanceof HTMLElement) buttons.set(id, el)
  else buttons.delete(id)
}
const indicator = ref<{ top: number; height: number; visible: boolean }>({ top: 0, height: 0, visible: false })
const indicatorReady = ref(false)
const placeIndicator = () => {
  const button = buttons.get(props.active)
  const activeItem = props.items.find(item => item.id === props.active)
  if (!button || !activeItem || !isActive(activeItem)) {
    indicator.value = { ...indicator.value, visible: false }
    return
  }
  // Layout offsets (relative to the rail), unaffected by enter transforms.
  indicator.value = { top: button.offsetTop + 9, height: Math.max(0, button.offsetHeight - 18), visible: true }
}
watch(() => [props.active, props.items, props.panelOpen], () => { void nextTick(placeIndicator) }, { deep: true })
let resizeObserver: ResizeObserver | undefined
onMounted(() => {
  placeIndicator()
  // Skip the glide for the very first placement.
  requestAnimationFrame(() => { indicatorReady.value = true })
  resizeObserver = new ResizeObserver(placeIndicator)
  if (nav.value) resizeObserver.observe(nav.value)
})
onBeforeUnmount(() => resizeObserver?.disconnect())
</script>

<template>
  <nav ref="nav" class="app-rail" aria-label="主导航">
    <span
      class="app-rail-indicator"
      :class="{ visible: indicator.visible, ready: indicatorReady, collapsed: !panelOpen }"
      :style="{ transform: `translateY(${indicator.top}px)`, height: `${indicator.height}px` }"
      aria-hidden="true"
    />
    <button v-if="brand" type="button" class="app-rail-brand" title="YARC · 文献库" aria-label="YARC 文献库" @click="emit('brand')">YARC</button>
    <div class="app-rail-group">
      <button
        v-for="item in groups.main"
        :key="item.id"
        :ref="setButton(item.id)"
        type="button"
        class="app-rail-btn"
        :class="{ active: isActive(item), collapsed: isActive(item) && !panelOpen, pressed: item.pressed }"
        :aria-current="isActive(item) ? 'page' : undefined"
        :aria-pressed="item.pressed"
        :aria-label="item.label"
        :title="titleFor(item)"
        @click="emit('select', item.id)"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path v-for="d in RAIL_ICONS[item.icon]" :key="d" :d="d" />
        </svg>
      </button>
    </div>
    <Transition name="rail-sub" @after-enter="placeIndicator" @after-leave="placeIndicator">
      <div v-if="groups.sub.length" class="app-rail-group app-rail-sub" role="group" :aria-label="subLabel">
        <span v-if="subLabel" class="app-rail-sub-label" :title="subLabel">{{ subLabel }}</span>
        <button
          v-for="item in groups.sub"
          :key="item.id"
          :ref="setButton(item.id)"
          type="button"
          class="app-rail-btn"
          :class="{ active: isActive(item), collapsed: isActive(item) && !panelOpen, pressed: item.pressed }"
          :aria-current="isActive(item) ? 'page' : undefined"
          :aria-pressed="item.pressed"
          :aria-label="item.label"
          :title="titleFor(item)"
          @click="emit('select', item.id)"
        >
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-for="d in RAIL_ICONS[item.icon]" :key="d" :d="d" />
          </svg>
        </button>
      </div>
    </Transition>
    <div class="app-rail-spacer" />
    <div class="app-rail-group">
      <button
        v-for="item in groups.bottom"
        :key="item.id"
        :ref="setButton(item.id)"
        type="button"
        class="app-rail-btn"
        :class="{ active: isActive(item), collapsed: isActive(item) && !panelOpen, pressed: item.pressed }"
        :aria-current="isActive(item) ? 'page' : undefined"
        :aria-pressed="item.pressed"
        :aria-label="item.label"
        :title="titleFor(item)"
        @click="emit('select', item.id)"
      >
        <Transition name="rail-icon" mode="out-in">
          <svg :key="item.icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-for="d in RAIL_ICONS[item.icon]" :key="d" :d="d" />
          </svg>
        </Transition>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.app-rail {
  position: relative;
  z-index: 3;
  flex: 0 0 var(--app-rail-width, 48px);
  width: var(--app-rail-width, 48px);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 8px 0 10px;
  background: var(--color-bg-card);
  border-right: 1px solid var(--color-border);
}
.app-rail-brand {
  margin: 2px 0 4px;
  padding: 3px 2px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  font-size: 11.5px;
  font-weight: 800;
  letter-spacing: -0.03em;
  cursor: pointer;
}
.app-rail-brand:hover { background: var(--color-bg-muted); }
.app-rail-group {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 100%;
}
.app-rail-sub { margin-top: 2px; }
.app-rail-sub::before {
  content: '';
  width: 26px;
  margin-bottom: 4px;
  border-top: 1px solid var(--color-border);
}
.app-rail-sub-label {
  max-width: 44px;
  overflow: hidden;
  font-size: 10px;
  line-height: 1.2;
  color: var(--color-text-muted);
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-rail-spacer { flex: 1; }
.app-rail-btn {
  position: relative;
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  transition: background 160ms ease, color 160ms ease, box-shadow 160ms ease, transform 120ms ease;
}
.app-rail-btn:hover {
  background: var(--color-bg-muted);
  color: var(--color-text);
}
.app-rail-btn:active { transform: scale(0.92); }
.app-rail-btn:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
.app-rail-btn.active,
.app-rail-btn.pressed {
  background: var(--color-primary-soft);
  color: var(--color-primary);
}
/* Active view whose panel is collapsed: keep the marker, drop the fill. */
.app-rail-btn.active.collapsed {
  background: transparent;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-primary) 35%, transparent);
}
.app-rail-indicator {
  position: absolute;
  top: 0;
  left: 0;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--color-primary);
  opacity: 0;
  pointer-events: none;
}
.app-rail-indicator.visible { opacity: 1; }
.app-rail-indicator.collapsed { opacity: 0.5; }
.app-rail-indicator.ready {
  transition: transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1), height 200ms ease, opacity 160ms ease;
}
.rail-sub-enter-active,
.rail-sub-leave-active { transition: opacity 180ms ease, transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1); }
.rail-sub-enter-from,
.rail-sub-leave-to { opacity: 0; transform: translateY(-6px); }
.rail-icon-enter-active,
.rail-icon-leave-active { transition: opacity 120ms ease, transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1); }
.rail-icon-enter-from { opacity: 0; transform: rotate(-60deg) scale(0.7); }
.rail-icon-leave-to { opacity: 0; transform: rotate(60deg) scale(0.7); }
@media (prefers-reduced-motion: reduce) {
  .app-rail-btn,
  .app-rail-indicator.ready { transition: none; }
}
</style>
