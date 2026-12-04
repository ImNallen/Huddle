import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import { plainText, readContent, type GifRef } from '@huddle/contracts'
import type { Activity, Unread } from './useServer'
import { threadKey, type GroupThread } from './chat'
import type { ChannelId, ConversationId, RoomId } from '@huddle/contracts'

export type ChannelNotifications = 'mentions' | 'all' | 'off'

export type NotificationSettings = {
  desktop: boolean
  sounds: boolean
  badge: boolean
  directs: boolean
  channels: ChannelNotifications
  calls: boolean
}

export const NOTIFICATION_STORAGE_KEY = 'huddle.notifications.v1'

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  desktop: true,
  sounds: true,
  badge: true,
  directs: true,
  channels: 'mentions',
  calls: true,
}

const ChannelScope = z.enum(['mentions', 'all', 'off']).catch('mentions')

// Each field falls back on its own, so one corrupt value never discards the rest.
const Stored = z
  .object({
    desktop: z.boolean().catch(DEFAULT_NOTIFICATION_SETTINGS.desktop),
    sounds: z.boolean().catch(DEFAULT_NOTIFICATION_SETTINGS.sounds),
    badge: z.boolean().catch(DEFAULT_NOTIFICATION_SETTINGS.badge),
    directs: z.boolean().catch(DEFAULT_NOTIFICATION_SETTINGS.directs),
    channels: ChannelScope,
    calls: z.boolean().catch(DEFAULT_NOTIFICATION_SETTINGS.calls),
  })
  .catch(DEFAULT_NOTIFICATION_SETTINGS)

export function parseNotificationSettings(raw: string | null): NotificationSettings {
  if (!raw) return DEFAULT_NOTIFICATION_SETTINGS
  try {
    return Stored.parse(JSON.parse(raw))
  } catch {
    return DEFAULT_NOTIFICATION_SETTINGS
  }
}

function load(): NotificationSettings {
  try {
    return parseNotificationSettings(localStorage.getItem(NOTIFICATION_STORAGE_KEY))
  } catch {
    return DEFAULT_NOTIFICATION_SETTINGS
  }
}

let current = load()
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function reload() {
  const next = load()
  if (JSON.stringify(next) === JSON.stringify(current)) return
  current = next
  emit()
}

function onStorage({ key }: StorageEvent) {
  if (key === null || key === NOTIFICATION_STORAGE_KEY) reload()
}

export const notificationSettings = () => current

/** Another window's change arrives through `storage` while anything is subscribed. */
export function subscribeNotificationSettings(listener: () => void) {
  if (!listeners.size) {
    current = load()
    if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size && typeof window !== 'undefined')
      window.removeEventListener('storage', onStorage)
  }
}

export function useNotificationSettings(): NotificationSettings {
  return useSyncExternalStore(
    subscribeNotificationSettings,
    notificationSettings,
    () => DEFAULT_NOTIFICATION_SETTINGS,
  )
}

export function updateNotificationSettings(patch: Partial<NotificationSettings>) {
  const next = Stored.parse({ ...current, ...patch })
  current = next
  try {
    localStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // The choice still applies in this window; it just won't outlive it.
  }
  emit()
}

export type IncomingAlert =
  | {
      kind: 'channel'
      channelId: ChannelId
      roomId: RoomId
      channelName: string
      roomName: string
      authorName: string
      preview: string
      mentioned: boolean
      cursor: string
    }
  | {
      kind: 'direct'
      conversationId: ConversationId
      authorName: string
      preview: string
      cursor: string
    }
  | {
      kind: 'group'
      thread: GroupThread
      groupName: string
      authorName: string
      preview: string
      cursor: string
    }

const MAX_PREVIEW = 140

export function previewText(message: { body: string; gif?: GifRef | null }): string {
  const raw = plainText(readContent({ body: message.body, gif: message.gif ?? null }))
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return 'New message'
  const chars = [...collapsed]
  return chars.length > MAX_PREVIEW
    ? `${chars
        .slice(0, MAX_PREVIEW - 1)
        .join('')
        .trimEnd()}…`
    : collapsed
}

export function alertTag(alert: IncomingAlert): string {
  switch (alert.kind) {
    case 'channel':
      return `channel:${alert.channelId}`
    case 'direct':
      return `direct:${alert.conversationId}`
    case 'group':
      return threadKey(alert.thread)
  }
}

export function shouldNotifyForAlert(
  alert: IncomingAlert,
  settings: NotificationSettings,
): boolean {
  if (alert.kind === 'direct' || alert.kind === 'group') return settings.directs
  if (settings.channels === 'off') return false
  if (settings.channels === 'all') return true
  return alert.mentioned
}

export type AlertDecision = {
  desktop: boolean
  sound: 'message' | 'direct' | null
}

/** Decides whether an incoming alert should pop a desktop alert, play a tone, or stay silent. */
export function decideAlert(
  alert: IncomingAlert,
  settings: NotificationSettings,
  context: {
    focused: boolean
    viewingSameThread: boolean
    covered: boolean
    deafened: boolean
  },
): AlertDecision {
  if (!shouldNotifyForAlert(alert, settings)) return { desktop: false, sound: null }
  const activelyReading = context.focused && context.viewingSameThread && !context.covered
  if (activelyReading) return { desktop: false, sound: null }
  const desktop = settings.desktop && !context.focused
  const sound =
    settings.sounds && !context.deafened ? (alert.kind === 'channel' ? 'message' : 'direct') : null
  return { desktop, sound }
}

export function formatAlert(alert: IncomingAlert): { title: string; body: string; tag: string } {
  const tag = alertTag(alert)
  switch (alert.kind) {
    case 'channel':
      return {
        title: alert.roomName
          ? `#${alert.channelName} · ${alert.roomName}`
          : `#${alert.channelName}`,
        body: `${alert.authorName}: ${alert.preview}`,
        tag,
      }
    case 'direct':
      return {
        title: alert.authorName,
        body: alert.preview,
        tag,
      }
    case 'group':
      return {
        title: alert.groupName,
        body: `${alert.authorName}: ${alert.preview}`,
        tag,
      }
  }
}

export function formatCallAlert(callerName: string, serverName: string, callId: string) {
  return {
    title: `${callerName} is calling`,
    body: serverName ? `Incoming private call on ${serverName}` : 'Incoming private call',
    tag: `call:${callId}`,
  }
}

export type BadgeSummary = {
  /** Number shown in `(N)` and the OS dock/app badge. */
  count: number
  /** True when there are unread channel messages not counted in `count`. */
  dot: boolean
  /** Formatted window/tab title. */
  title: string
}

export function badgeSummary(
  serverName: string,
  unread: Unread,
  settings: NotificationSettings,
  incomingCall: boolean,
): BadgeSummary {
  const base = serverName || 'Huddle'
  if (!settings.badge) return { count: 0, dot: false, title: base }

  let directUnread = 0
  let channelUnread = 0
  let channelMentions = 0
  for (const [key, activity] of unread) {
    if (key.startsWith('channel:')) {
      channelUnread += activity.count
      channelMentions += activity.mentions
    } else {
      directUnread += activity.count
    }
  }

  const countedDirects = settings.directs ? directUnread : 0
  const countedChannels =
    settings.channels === 'all'
      ? channelUnread
      : settings.channels === 'mentions'
        ? channelMentions
        : 0
  const callBonus = settings.calls && incomingCall ? 1 : 0
  const count = countedDirects + countedChannels + callBonus
  const dot = count === 0 && (channelUnread > 0 || directUnread > 0)
  const title = count > 0 ? `(${count}) ${base}` : dot ? `• ${base}` : base
  return { count, dot, title }
}

export function notificationsSummaryLabel(settings: NotificationSettings): string {
  const anySource = settings.directs || settings.channels !== 'off' || settings.calls
  const anyDelivery = settings.desktop || settings.sounds || settings.badge
  if (!anySource || !anyDelivery) return 'Off'
  if (settings.desktop && settings.sounds) return 'On'
  if (settings.desktop) return 'Desktop'
  if (settings.sounds) return 'Sounds'
  return 'Badge'
}

export type UnreadCounts = ReadonlyMap<string, Activity>
