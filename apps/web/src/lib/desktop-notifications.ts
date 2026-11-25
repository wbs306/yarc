export const DESKTOP_NOTIFICATIONS_KEY = 'yarc_desktop_notifications'

export const getDesktopNotificationPermission = (): NotificationPermission | 'unsupported' => {
  if (typeof window === 'undefined' || !window.isSecureContext || typeof window.Notification !== 'function') {
    return 'unsupported'
  }
  return window.Notification.permission
}

export const desktopNotificationsEnabled = () => {
  try { return localStorage.getItem(DESKTOP_NOTIFICATIONS_KEY) === 'true' } catch { return false }
}

export const setDesktopNotificationsEnabled = (enabled: boolean) => {
  localStorage.setItem(DESKTOP_NOTIFICATIONS_KEY, String(enabled))
}

export const notifyInBackground = (kind: 'answer' | 'question', id: string) => {
  if (getDesktopNotificationPermission() !== 'granted' || !desktopNotificationsEnabled()) return
  if (document.visibilityState === 'visible' && document.hasFocus()) return

  try {
    // Keep conversation titles and contents out of the system notification history.
    const notification = new window.Notification('YARC', {
      body: kind === 'answer' ? 'AI 已回答完毕。' : 'AI 有问题等待你回答。',
      tag: `yarc-${kind}-${id}`,
    })
    notification.onclick = () => {
      window.focus()
      notification.close()
    }
  } catch {
    // Some browsers expose the API but don't support page-created notifications.
    // Delivery failures must not interfere with the stream or the dialog.
  }
}
