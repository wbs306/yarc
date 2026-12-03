<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { AntigravityPaperReferenceEvent } from '@yarc/shared'
import { useThemeStore } from '@/stores/theme'
import { usePaperStore } from '@/stores/paper'
import { usePaperReferenceStore } from '@/stores/paperReference'
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue'
const PaperReferenceDialog = defineAsyncComponent(() => import('@/components/papers/PaperReferenceDialog.vue'))

const theme = useThemeStore()
const paperStore = usePaperStore()

const route = useRoute()
const router = useRouter()
const references = usePaperReferenceStore()
const referencesVisited = ref(false)
// Keep nested import dialogs and their background job polling alive after the
// popover closes, but do not load any of this UI on the first application visit.
watch(() => references.open, open => { if (open) referencesVisited.value = true }, { immediate: true })

const onAntigravityReference = async (event: Event) => {
  if (!route.name || route.name === 'login') return
  const detail = (event as CustomEvent<AntigravityPaperReferenceEvent>).detail
  if (detail?.type !== 'antigravity-paper-reference') return
  if (detail.kind === 'local') {
    references.close()
    await router.push({ name: 'paper-detail', params: { id: detail.paperId } })
  } else if (detail.kind === 'external') {
    references.close()
    window.dispatchEvent(new CustomEvent('yarc-open-temporary-pdf', { detail: detail.paper }))
  }
}

onMounted(() => window.addEventListener('yarc-antigravity-paper-reference', onAntigravityReference))
onBeforeUnmount(() => {
  window.removeEventListener('yarc-antigravity-paper-reference', onAntigravityReference)
  paperStore.disconnectSSE()
})
watch(() => !!route.name && route.name !== 'login', (authenticatedPage) => {
  if (!authenticatedPage) { paperStore.disconnectSSE(); return }
  void theme.loadRemote()
  paperStore.connectSSE()
}, { immediate: true })
</script>

<template>
  <router-view v-slot="{ Component }">
    <component :is="Component" v-if="Component" />
    <div v-else class="startup-shell" aria-busy="true">
      <div class="app-header startup-header">YARC</div>
      <main class="app-main startup-main" role="status">正在加载工作台…</main>
    </div>
  </router-view>
  <ConfirmDialog />
  <PaperReferenceDialog v-if="referencesVisited" />
</template>

<style scoped>
.startup-shell { height: 100dvh; display: flex; flex-direction: column; }
.startup-header { height: 56px; flex-shrink: 0; display: flex; align-items: center; padding: 0 24px; font-weight: 700; border-bottom: 1px solid var(--color-border); }
.startup-main { flex: 1; display: grid; place-items: center; color: var(--color-text-muted); }
</style>
