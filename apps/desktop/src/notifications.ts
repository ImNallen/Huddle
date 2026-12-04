import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window'
import {
  isPermissionGranted,
  onAction,
  removeActive,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification'
import type { NotificationHost, NotificationPermissionState } from '@huddle/ui'

function idForTag(tag: string): number {
  let hash = 2166136261
  for (let i = 0; i < tag.length; i++) {
    hash ^= tag.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash & 0x7fffffff || 1
}

export function createDesktopNotificationHost(): NotificationHost {
  let denied = false
  let nextToken = 0
  const active = new Map<number, { token: number; onClick?: () => void }>()
  let listening: Promise<void> | null = null

  function ensureActionListener() {
    if (listening) return listening
    listening = onAction((event) => {
      const id = event.notification?.id
      const entry = id !== undefined ? active.get(id) : undefined
      if (id !== undefined) active.delete(id)
      void focusWindow()
      entry?.onClick?.()
    })
      .then(() => undefined)
      .catch(() => {
        listening = null
      })
    return listening
  }

  function currentWindow() {
    try {
      return getCurrentWindow()
    } catch {
      return null
    }
  }

  async function focusWindow() {
    const win = currentWindow()
    if (!win) return
    await win.unminimize().catch(() => {})
    await win.setFocus().catch(() => {})
  }

  return {
    async permission(): Promise<NotificationPermissionState> {
      try {
        if (await isPermissionGranted()) {
          denied = false
          return 'granted'
        }
        return denied ? 'denied' : 'default'
      } catch {
        return 'unsupported'
      }
    },
    async requestPermission(): Promise<NotificationPermissionState> {
      try {
        if (await isPermissionGranted()) {
          denied = false
          return 'granted'
        }
        const next = await requestPermission()
        if (next === 'granted') {
          denied = false
          return 'granted'
        }
        denied = next === 'denied'
        return denied ? 'denied' : 'default'
      } catch {
        return 'unsupported'
      }
    },
    async notify(alert) {
      try {
        if (!(await isPermissionGranted())) return null
        await ensureActionListener()
        const id = idForTag(alert.tag)
        const token = ++nextToken
        active.set(id, { token, onClick: alert.onClick })
        sendNotification({
          id,
          title: alert.title,
          body: alert.body,
          group: alert.tag,
          silent: alert.silent,
          autoCancel: true,
        })
        return {
          close: () => {
            if (active.get(id)?.token !== token) return
            active.delete(id)
            void removeActive([{ id }]).catch(() => {})
          },
        }
      } catch {
        return null
      }
    },
    setBadge(count) {
      void currentWindow()
        ?.setBadgeCount(count > 0 ? count : undefined)
        .catch(() => {})
    },
    requestAttention(urgent) {
      void currentWindow()
        ?.requestUserAttention(
          urgent ? UserAttentionType.Critical : UserAttentionType.Informational,
        )
        .catch(() => {})
    },
    focusWindow,
  }
}

export const desktopNotifications = createDesktopNotificationHost()
