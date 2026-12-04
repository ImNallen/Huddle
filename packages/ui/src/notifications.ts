import { useCallback, useEffect, useRef, useState } from 'react'
import type { CallId, DirectCall, UserId } from '@huddle/contracts'
import type { Unread } from './useServer'
import {
  alertTag,
  badgeSummary,
  decideAlert,
  formatAlert,
  formatCallAlert,
  notificationSettings,
  useNotificationSettings,
  type IncomingAlert,
} from './notificationSettings'
import { playNotificationTone, startRingtone } from './notificationSounds'

export type NotificationPermissionState = 'default' | 'granted' | 'denied' | 'unsupported'

export type DesktopAlert = {
  title: string
  body: string
  tag: string
  silent?: boolean
  onClick?: () => void
}

export type ActiveNotification = {
  close: () => void
}

export type NotificationHost = {
  permission: () => Promise<NotificationPermissionState>
  requestPermission: () => Promise<NotificationPermissionState>
  notify: (alert: DesktopAlert) => Promise<ActiveNotification | null>
  setBadge?: (count: number) => void | Promise<void>
  requestAttention?: (urgent: boolean) => void | Promise<void>
  focusWindow?: () => void | Promise<void>
}

type BadgingNavigator = Navigator & {
  setAppBadge?: (count?: number) => Promise<void>
  clearAppBadge?: () => Promise<void>
}

function browserPermission(): NotificationPermissionState {
  if (typeof Notification === 'undefined') return 'unsupported'
  const state = Notification.permission
  if (state === 'granted' || state === 'denied' || state === 'default') return state
  return 'default'
}

export function browserNotificationHost(): NotificationHost {
  return {
    async permission() {
      return browserPermission()
    },
    async requestPermission() {
      if (typeof Notification === 'undefined') return 'unsupported'
      try {
        const result = await Notification.requestPermission()
        return result === 'granted' || result === 'denied' ? result : 'default'
      } catch {
        return browserPermission()
      }
    },
    async notify(alert) {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return null
      try {
        const item = new Notification(alert.title, {
          body: alert.body,
          tag: alert.tag,
          silent: alert.silent,
        })
        item.onclick = () => {
          window.focus()
          alert.onClick?.()
          item.close()
        }
        return { close: () => item.close() }
      } catch {
        return null
      }
    },
    setBadge(count) {
      const nav = typeof navigator !== 'undefined' ? (navigator as BadgingNavigator) : null
      if (!nav) return
      if (count > 0 && typeof nav.setAppBadge === 'function')
        void nav.setAppBadge(count).catch(() => {})
      else if (count <= 0 && typeof nav.clearAppBadge === 'function')
        void nav.clearAppBadge().catch(() => {})
    },
    focusWindow() {
      if (typeof window !== 'undefined') window.focus()
    },
  }
}

export const defaultNotificationHost = browserNotificationHost()

export function useNotificationPermission(host: NotificationHost = defaultNotificationHost) {
  const [permission, setPermission] = useState<NotificationPermissionState | null>(null)
  const refresh = useCallback(async () => {
    try {
      setPermission(await host.permission())
    } catch {
      setPermission('unsupported')
    }
  }, [host])
  useEffect(() => {
    void refresh()
    const onFocus = () => void refresh()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    let status: PermissionStatus | null = null
    let gone = false
    navigator.permissions
      ?.query({ name: 'notifications' as PermissionName })
      .then((result) => {
        if (gone) return
        status = result
        result.addEventListener('change', onFocus)
      })
      .catch(() => {})
    return () => {
      gone = true
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      status?.removeEventListener('change', onFocus)
    }
  }, [refresh])
  const request = useCallback(async () => {
    try {
      const next = await host.requestPermission()
      setPermission(next)
      return next
    } catch {
      setPermission('denied')
      return 'denied' as const
    }
  }, [host])
  return { permission, refresh, request }
}

const SOUND_COOLDOWN_MS = 1200

function isWindowFocused() {
  if (typeof document === 'undefined') return true
  return document.visibilityState === 'visible' && document.hasFocus()
}

export function useNotifications({
  host = defaultNotificationHost,
  userId,
  serverName,
  openKey,
  covered,
  deafened,
  unread,
  directCall,
  onOpenAlert,
  onOpenCall,
}: {
  host?: NotificationHost
  userId: UserId
  serverName: string
  openKey: string | null
  covered: boolean
  deafened: boolean
  unread: Unread
  directCall: DirectCall | null
  onOpenAlert: (alert: IncomingAlert) => void
  onOpenCall: (call: DirectCall) => void
}) {
  const settings = useNotificationSettings()
  const openKeyRef = useRef(openKey)
  openKeyRef.current = openKey
  const coveredRef = useRef(covered)
  coveredRef.current = covered
  const deafenedRef = useRef(deafened)
  deafenedRef.current = deafened
  const onOpenAlertRef = useRef(onOpenAlert)
  onOpenAlertRef.current = onOpenAlert
  const onOpenCallRef = useRef(onOpenCall)
  onOpenCallRef.current = onOpenCall
  const hostRef = useRef(host)
  hostRef.current = host

  const lastSoundAt = useRef(0)
  const activeAlerts = useRef(new Map<string, ActiveNotification>())
  const alertGeneration = useRef(new Map<string, number>())
  const notifiedCall = useRef<CallId | null>(null)
  const callAlert = useRef<ActiveNotification | null>(null)
  const ringtone = useRef<{ stop: () => void } | null>(null)

  const closeTag = useCallback((tag: string) => {
    alertGeneration.current.set(tag, (alertGeneration.current.get(tag) ?? 0) + 1)
    const existing = activeAlerts.current.get(tag)
    if (!existing) return
    activeAlerts.current.delete(tag)
    existing.close()
  }, [])

  // Dismiss any open OS notifications for the thread once the user looks at it.
  useEffect(() => {
    if (openKey && !covered && isWindowFocused()) closeTag(openKey)
  }, [openKey, covered, closeTag])

  useEffect(() => {
    const onFocus = () => {
      if (openKeyRef.current && !coveredRef.current && isWindowFocused())
        closeTag(openKeyRef.current)
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [closeTag])

  // Incoming private call ringtone + desktop notification + OS attention.
  const incomingCall =
    directCall?.state === 'ringing' && directCall.calleeId === userId ? directCall : null

  useEffect(() => {
    if (!incomingCall || !settings.calls) {
      ringtone.current?.stop()
      ringtone.current = null
      callAlert.current?.close()
      callAlert.current = null
      return
    }
    if (settings.sounds && !deafened) {
      if (!ringtone.current) ringtone.current = startRingtone()
    } else {
      ringtone.current?.stop()
      ringtone.current = null
    }
    if (notifiedCall.current !== incomingCall.id) {
      notifiedCall.current = incomingCall.id
      if (!isWindowFocused()) {
        void hostRef.current.requestAttention?.(true)
        if (settings.desktop) {
          const payload = formatCallAlert(incomingCall.callerName, serverName, incomingCall.id)
          void hostRef.current
            .notify({
              ...payload,
              silent: true,
              onClick: () => {
                void hostRef.current.focusWindow?.()
                onOpenCallRef.current(incomingCall)
              },
            })
            .then((handle) => {
              if (!handle) return
              if (notifiedCall.current !== incomingCall.id) {
                handle.close()
                return
              }
              callAlert.current?.close()
              callAlert.current = handle
            })
        }
      }
    }
  }, [incomingCall, settings.calls, settings.sounds, settings.desktop, deafened, serverName])

  // Clean up sounds and open alerts on unmount (account switch, server switch, sign-off).
  useEffect(() => {
    return () => {
      ringtone.current?.stop()
      ringtone.current = null
      callAlert.current?.close()
      callAlert.current = null
      for (const handle of activeAlerts.current.values()) handle.close()
      activeAlerts.current.clear()
      if (typeof document !== 'undefined') document.title = 'Huddle'
      try {
        void Promise.resolve(hostRef.current.setBadge?.(0)).catch(() => {})
      } catch {
        // Never break teardown if the host bridge is unavailable.
      }
    }
  }, [])

  // Window title and OS app/dock badge synced to unread counts and settings.
  const badge = badgeSummary(serverName, unread, settings, Boolean(incomingCall))
  useEffect(() => {
    if (typeof document !== 'undefined') document.title = badge.title
    try {
      void Promise.resolve(hostRef.current.setBadge?.(badge.count)).catch(() => {})
    } catch {
      // Keep rendering even if badge updates fail in a restricted shell.
    }
  }, [badge.title, badge.count])

  const handleAlerts = useCallback((batch: IncomingAlert[]) => {
    if (!batch.length) return
    const current = notificationSettings()
    const focused = isWindowFocused()
    const coveredNow = coveredRef.current
    const deafenedNow = deafenedRef.current

    // Coalesce to the latest eligible alert per thread within a batch, and play at most one tone.
    let soundToPlay: 'message' | 'direct' | null = null
    const desktopByTag = new Map<string, IncomingAlert>()

    for (const alert of batch) {
      const tag = alertTag(alert)
      const viewingSameThread = openKeyRef.current === tag
      const decision = decideAlert(alert, current, {
        focused,
        viewingSameThread,
        covered: coveredNow,
        deafened: deafenedNow,
      })
      if (decision.sound) {
        // Direct/group tone takes precedence over channel tone when both arrive together.
        if (soundToPlay !== 'direct') soundToPlay = decision.sound
      }
      if (decision.desktop) desktopByTag.set(tag, alert)
    }

    if (soundToPlay) {
      const now = Date.now()
      if (now - lastSoundAt.current >= SOUND_COOLDOWN_MS) {
        lastSoundAt.current = now
        playNotificationTone(soundToPlay)
      }
    }

    if (desktopByTag.size) {
      void hostRef.current.requestAttention?.(false)
      for (const [tag, alert] of desktopByTag) {
        const formatted = formatAlert(alert)
        closeTag(tag)
        const generation = alertGeneration.current.get(tag) ?? 0
        void hostRef.current
          .notify({
            ...formatted,
            // Huddle handles audio via synthesized chimes and must stay silent when muted or deafened.
            silent: true,
            onClick: () => {
              void hostRef.current.focusWindow?.()
              onOpenAlertRef.current(alert)
            },
          })
          .then((handle) => {
            if (!handle) return
            if (alertGeneration.current.get(tag) !== generation) {
              handle.close()
              return
            }
            activeAlerts.current.set(tag, handle)
          })
      }
    }
  }, [])

  return { handleAlerts, badge }
}
