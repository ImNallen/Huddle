import { useId, useState } from 'react'
import { Bell, BellOff, MessageSquare } from 'lucide-react'
import { Alert } from './primitives'
import {
  defaultNotificationHost,
  useNotificationPermission,
  type NotificationHost,
} from './notifications'
import {
  updateNotificationSettings,
  useNotificationSettings,
  type ChannelNotifications,
} from './notificationSettings'
import { playNotificationTone } from './notificationSounds'

const CHANNEL_CHOICES: readonly {
  value: ChannelNotifications
  label: string
  detail: string
}[] = [
  {
    value: 'mentions',
    label: 'Mentions only',
    detail: 'Only when someone @mentions you in a channel.',
  },
  {
    value: 'all',
    label: 'All messages',
    detail: 'Every new message in text channels.',
  },
  {
    value: 'off',
    label: 'Nothing',
    detail: 'Silence alerts for text channels.',
  },
]

function SwitchRow({
  label,
  detail,
  checked,
  disabled,
  onChange,
}: {
  label: string
  detail: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  const id = useId()
  const detailId = useId()
  return (
    <div className={`notify-row ${disabled ? 'is-disabled' : ''}`}>
      <div className="notify-row-text">
        <label htmlFor={id}>{label}</label>
        <p id={detailId}>{detail}</p>
      </div>
      <input
        id={id}
        className="notify-switch"
        type="checkbox"
        role="switch"
        aria-describedby={detailId}
        checked={checked}
        disabled={disabled}
        {...({ switch: '' } as Record<string, string>)}
        onChange={(event) => onChange(event.target.checked)}
      />
    </div>
  )
}

export function NotificationsTab({ host = defaultNotificationHost }: { host?: NotificationHost }) {
  const settings = useNotificationSettings()
  const { permission, refresh, request } = useNotificationPermission(host)
  const [asking, setAsking] = useState(false)
  const [status, setStatus] = useState('')
  const [problem, setProblem] = useState('')
  const channelGroupName = useId()

  async function enableDesktop() {
    setAsking(true)
    setProblem('')
    setStatus('')
    try {
      const next = await request()
      if (next === 'granted') setStatus('Desktop notifications are on for this device.')
      else if (next === 'denied')
        setProblem(
          'Notifications were blocked. Allow Huddle in your browser or system settings, then try again.',
        )
    } finally {
      setAsking(false)
    }
  }

  async function sendTest() {
    setProblem('')
    setStatus('')
    if (!settings.desktop && !settings.sounds) {
      setProblem('Turn on desktop notifications or notification sounds to test alerts.')
      return
    }
    if (settings.sounds) playNotificationTone('direct')
    if (!settings.desktop) {
      setStatus('Played the notification chime.')
      return
    }
    let state = permission ?? (await host.permission())
    if (state === 'default') state = await request()
    if (state === 'granted') {
      const shown = await host.notify({
        title: 'Huddle',
        body: 'Notifications are working on this device.',
        tag: 'huddle:test',
        silent: settings.sounds,
      })
      if (shown) {
        setStatus(
          settings.sounds ? 'Test notification sent with sound.' : 'Test notification sent.',
        )
        return
      }
      setProblem("Huddle couldn't show a desktop notification.")
      return
    }
    if (state === 'denied') {
      setProblem(
        settings.sounds
          ? 'Played the chime, but desktop notifications are blocked in your browser or system settings.'
          : 'Desktop notifications are blocked in your browser or system settings.',
      )
      return
    }
    setProblem(
      settings.sounds
        ? 'Played the chime, but this browser does not support desktop notifications.'
        : 'This browser does not support desktop notifications.',
    )
  }

  const banner =
    permission === 'default' && settings.desktop
      ? {
          text: 'Allow desktop notifications so Huddle can alert you while it is in the background.',
          action: asking ? 'Waiting…' : 'Enable notifications',
          onAction: () => void enableDesktop(),
        }
      : permission === 'denied' && settings.desktop
        ? {
            text: 'Desktop notifications are blocked. Allow them in your browser or system settings, then check again.',
            action: 'Check again',
            onAction: () => {
              setProblem('')
              setStatus('')
              void refresh()
            },
          }
        : permission === 'unsupported' && settings.desktop
          ? {
              text: "This browser doesn't support desktop notifications. Sounds and unread badges still work.",
              action: null,
              onAction: undefined,
            }
          : null

  return (
    <>
      <section className="voice-card" aria-labelledby="notify-delivery">
        <h2 id="notify-delivery">
          <Bell size={18} aria-hidden="true" />
          Alerts
        </h2>
        {banner && (
          <div className="voice-banner">
            <BellOff size={18} aria-hidden="true" />
            <p>{banner.text}</p>
            {banner.action && (
              <button
                type="button"
                className="button primary small"
                disabled={asking}
                onClick={banner.onAction}
              >
                {banner.action}
              </button>
            )}
          </div>
        )}
        <div className="notify-list">
          <SwitchRow
            label="Desktop notifications"
            detail="Show alerts when Huddle is in the background or another window is focused."
            checked={settings.desktop}
            onChange={(desktop) => {
              setProblem('')
              setStatus('')
              updateNotificationSettings({ desktop })
            }}
          />
          <SwitchRow
            label="Notification sounds"
            detail="Play a chime for incoming messages and a ringtone for private calls."
            checked={settings.sounds}
            onChange={(sounds) => {
              setProblem('')
              setStatus('')
              updateNotificationSettings({ sounds })
            }}
          />
          <SwitchRow
            label="Unread badge"
            detail="Show unread counts in the window title and app badge."
            checked={settings.badge}
            onChange={(badge) => updateNotificationSettings({ badge })}
          />
        </div>
        <div className="voice-test">
          <div className="voice-test-text">
            <strong>Test alert</strong>
            <p>Sends a sample alert and chime.</p>
          </div>
          <button type="button" className="voice-button" onClick={() => void sendTest()}>
            Send test alert
          </button>
        </div>
        {status && (
          <p className="notify-status" role="status">
            {status}
          </p>
        )}
        <Alert message={problem} />
      </section>

      <section className="voice-card" aria-labelledby="notify-sources">
        <h2 id="notify-sources">
          <MessageSquare size={18} aria-hidden="true" />
          What notifies you
        </h2>
        <div className="notify-list">
          <SwitchRow
            label="Direct messages and groups"
            detail="Alert on new direct messages and private group chats."
            checked={settings.directs}
            onChange={(directs) => updateNotificationSettings({ directs })}
          />
          <SwitchRow
            label="Incoming private calls"
            detail="Ring and show an alert when someone starts a private call with you."
            checked={settings.calls}
            onChange={(calls) => updateNotificationSettings({ calls })}
          />
        </div>
        <fieldset className="notify-scope">
          <legend>Channel messages</legend>
          <div className="notify-radios" role="radiogroup" aria-label="Channel messages">
            {CHANNEL_CHOICES.map(({ value, label, detail }) => (
              <label key={value} className="notify-radio">
                <input
                  type="radio"
                  name={channelGroupName}
                  value={value}
                  checked={settings.channels === value}
                  onChange={() => updateNotificationSettings({ channels: value })}
                />
                <span>
                  <strong>{label}</strong>
                  <small>{detail}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </section>

      <p className="settings-footnote">
        Notification choices stay on this device. Sounds pause automatically while you are deafened.
      </p>
    </>
  )
}
