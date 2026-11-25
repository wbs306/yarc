import { createRouter, createWebHistory } from 'vue-router'
import { installLastPageRestoration } from '@/lib/last-page'
import { createSessionCheck } from '@/lib/session-check'

const loadWorkbench = () => import('@/pages/PapersPage.vue')

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      name: 'home',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/pages/LoginPage.vue'),
    },
    {
      path: '/papers',
      redirect: '/',
    },
    {
      path: '/paper/:id',
      name: 'paper-detail',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/projects',
      name: 'projects',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/projects/:id',
      name: 'project-workspace',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/projects/:id/settings',
      name: 'project-settings',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/files',
      name: 'files',
      component: () => import('@/pages/PapersPage.vue'),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/pages/PapersPage.vue'),
    },
  ],
})

async function hasValidSession(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'include' })
    if (res.ok) {
      localStorage.setItem('yarc_auth', '1')
      return true
    }
  } catch {}
  localStorage.removeItem('yarc_auth')
  return false
}

const checkSession = createSessionCheck(hasValidSession)

installLastPageRestoration(router, {
  getItem: key => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
})

router.beforeEach(async (to) => {
  // Download public UI code while validating the session, not one RTT later.
  // Protected components and their requests still wait for the auth result.
  if (to.name !== 'login') void loadWorkbench().catch(() => {})
  // Nearby workspace/tab switches need not wait for another network RTT.
  // Login/logout and an API 401 clear the marker and force revalidation.
  const loggedIn = await checkSession(to.name === 'login' || localStorage.getItem('yarc_auth') !== '1')

  if (to.name === 'login') {
    return loggedIn ? { name: 'home' } : true
  }

  if (!loggedIn) {
    return { name: 'login', query: { next: to.fullPath } }
  }

  return true
})

export default router
