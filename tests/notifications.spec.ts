import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Channel, Room } from '../packages/contracts/src/index'
import { browserApp, member } from './accounts'
import { useScratchServer } from './server'

const server = useScratchServer('api')

type SentAlert = {
  id: number
  title: string
  body: string
  tag: string
  silent: boolean
  closed: boolean
}

type NotificationProbe = {
  permission: 'default' | 'granted' | 'denied'
  nextPermission: 'granted' | 'denied'
  focused: boolean
  sent: SentAlert[]
  badges: number[]
  sounds: number
  click: (id: number) => void
}

declare global {
  interface Window {
    notifyProbe: NotificationProbe
  }
}

async function installNotificationProbe(
  context: BrowserContext,
  options: {
    permission?: 'default' | 'granted' | 'denied' | 'unsupported'
    nextPermission?: 'granted' | 'denied'
    focused?: boolean
  } = {},
) {
  await context.addInitScript(
    ({ initialPermission, nextPermission, initialFocused }) => {
      const listeners = new Map<number, () => void>()
      const probe: NotificationProbe = {
        permission: initialPermission === 'unsupported' ? 'default' : initialPermission,
        nextPermission,
        focused: initialFocused,
        sent: [],
        badges: [],
        sounds: 0,
        click(id: number) {
          listeners.get(id)?.()
        },
      }
      window.notifyProbe = probe

      document.hasFocus = () => probe.focused

      if (initialPermission === 'unsupported') {
        Object.defineProperty(window, 'Notification', {
          configurable: true,
          value: undefined,
        })
      } else {
        let nextId = 0
        class FakeNotification {
          static get permission() {
            return probe.permission
          }
          static async requestPermission() {
            probe.permission = probe.nextPermission
            return probe.permission
          }
          onclick: ((this: Notification, ev: Event) => unknown) | null = null
          private readonly record: SentAlert
          constructor(title: string, init?: NotificationOptions) {
            const id = ++nextId
            this.record = {
              id,
              title,
              body: init?.body ?? '',
              tag: init?.tag ?? '',
              silent: Boolean(init?.silent),
              closed: false,
            }
            probe.sent.push(this.record)
            listeners.set(id, () => {
              this.onclick?.call(this as unknown as Notification, new Event('click'))
            })
          }
          close() {
            this.record.closed = true
            listeners.delete(this.record.id)
          }
        }
        Object.defineProperty(window, 'Notification', {
          configurable: true,
          value: FakeNotification,
        })
      }

      Object.defineProperty(navigator, 'setAppBadge', {
        configurable: true,
        value: async (count = 0) => {
          probe.badges.push(count)
        },
      })
      Object.defineProperty(navigator, 'clearAppBadge', {
        configurable: true,
        value: async () => {
          probe.badges.push(0)
        },
      })

      const NativeAudioContext = window.AudioContext
      if (NativeAudioContext) {
        window.AudioContext = class extends NativeAudioContext {
          constructor(...args: ConstructorParameters<typeof NativeAudioContext>) {
            super(...args)
            probe.sounds += 1
          }
        }
      }
    },
    {
      initialPermission: options.permission ?? 'granted',
      nextPermission: options.nextPermission ?? 'granted',
      initialFocused: options.focused ?? true,
    },
  )
}

let personCount = 0
async function newPerson(
  browser: Browser,
  options?: Parameters<typeof installNotificationProbe>[1],
) {
  const context = await browser.newContext()
  await installNotificationProbe(context, options)
  const page = await context.newPage()
  const name = `notify${++personCount}`
  await member(server.admin, page, name, browserApp)
  return { context, page, name }
}

const settings = (page: Page) => page.getByRole('dialog', { name: 'Settings', exact: true })
async function openNotifications(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await settings(page).getByRole('button', { name: 'Notifications', exact: true }).click()
  await expect(
    settings(page).getByRole('heading', { name: 'Notifications', level: 1 }),
  ).toBeVisible()
}

test('Notifications settings handle permissions, test alerts, persistence, corrupt storage, and cross-window sync', async ({
  browser,
}) => {
  const { context, page } = await newPerson(browser, {
    permission: 'default',
    nextPermission: 'granted',
  })
  try {
    await openNotifications(page)
    const dialog = settings(page)
    await expect(
      dialog.getByText(
        'Allow desktop notifications so Huddle can alert you while it is in the background.',
      ),
    ).toBeVisible()

    // Request permission via the banner button.
    await dialog.getByRole('button', { name: 'Enable notifications', exact: true }).click()
    await expect(dialog.getByRole('button', { name: 'Enable notifications' })).toHaveCount(0)
    await expect(dialog.getByRole('status')).toHaveText(
      'Desktop notifications are on for this device.',
    )

    // Send a test alert.
    await dialog.getByRole('button', { name: 'Send test alert', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText('Test notification sent with sound.')
    const sent = await page.evaluate(() => window.notifyProbe.sent)
    expect(sent.at(-1)).toMatchObject({
      title: 'Huddle',
      body: 'Notifications are working on this device.',
      tag: 'huddle:test',
      silent: true,
    })

    // Toggle switches and channel scope, then verify persistence across reload.
    await dialog.getByRole('switch', { name: 'Notification sounds' }).click()
    await dialog.getByRole('radio', { name: /All messages/ }).check()
    await dialog.getByRole('switch', { name: 'Unread badge' }).click()

    // Second window in the same browser context picks up changes via storage events.
    const second = await context.newPage()
    await second.goto(browserApp)
    await openNotifications(second)
    await expect(
      settings(second).getByRole('switch', { name: 'Notification sounds' }),
    ).not.toBeChecked()
    await expect(settings(second).getByRole('radio', { name: /All messages/ })).toBeChecked()
    await expect(settings(second).getByRole('switch', { name: 'Unread badge' })).not.toBeChecked()
    await settings(second).getByRole('switch', { name: 'Notification sounds' }).click()
    await expect(dialog.getByRole('switch', { name: 'Notification sounds' })).toBeChecked()
    await second.close()

    await page.reload()
    await openNotifications(page)
    await expect(dialog.getByRole('switch', { name: 'Notification sounds' })).toBeChecked()
    await expect(dialog.getByRole('radio', { name: /All messages/ })).toBeChecked()
    await expect(dialog.getByRole('switch', { name: 'Unread badge' })).not.toBeChecked()

    // Turning off both desktop and sounds makes Test alert explain what to enable.
    await dialog.getByRole('switch', { name: 'Desktop notifications' }).click()
    await dialog.getByRole('switch', { name: 'Notification sounds' }).click()
    await dialog.getByRole('button', { name: 'Send test alert', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText(
      'Turn on desktop notifications or notification sounds to test alerts.',
    )

    // Corrupt storage falls back cleanly without breaking valid fields.
    await page.evaluate(() =>
      localStorage.setItem(
        'huddle.notifications.v1',
        JSON.stringify({ desktop: false, channels: 'invalid', sounds: 123 }),
      ),
    )
    await page.reload()
    await openNotifications(page)
    await expect(dialog.getByRole('switch', { name: 'Desktop notifications' })).not.toBeChecked()
    await expect(dialog.getByRole('switch', { name: 'Notification sounds' })).toBeChecked()
    await expect(dialog.getByRole('radio', { name: /Mentions only/ })).toBeChecked()
  } finally {
    await context.close()
  }
})

test('Notifications settings explain denied and unsupported browser permission states', async ({
  browser,
}) => {
  const denied = await newPerson(browser, { permission: 'denied' })
  try {
    await openNotifications(denied.page)
    await expect(
      settings(denied.page).getByText(
        'Desktop notifications are blocked. Allow them in your browser or system settings, then check again.',
      ),
    ).toBeVisible()
    await expect(
      settings(denied.page).getByRole('button', { name: 'Check again', exact: true }),
    ).toBeVisible()
  } finally {
    await denied.context.close()
  }

  const unsupported = await newPerson(browser, { permission: 'unsupported' })
  try {
    await openNotifications(unsupported.page)
    await expect(
      settings(unsupported.page).getByText(
        "This browser doesn't support desktop notifications. Sounds and unread badges still work.",
      ),
    ).toBeVisible()
  } finally {
    await unsupported.context.close()
  }
})

test('mentions, DMs, click-to-open, unread badges, focus suppression, and deafen work end to end', async ({
  browser,
}) => {
  const room = Room.parse((await server.admin.call('/api/rooms', { name: 'Alert room' })).value)
  const channel = Channel.parse(
    (await server.admin.call('/api/channels', { roomId: room.id, name: 'general', kind: 'text' }))
      .value,
  )

  const ada = await newPerson(browser, { permission: 'granted', focused: false })
  const maya = await newPerson(browser, { permission: 'granted', focused: true })
  try {
    await expect(ada.page).toHaveTitle('Huddle UI')

    // 1. Plain channel message under default "Mentions only": dot in title, badge 0, no popup/sound.
    await maya.page
      .getByRole('navigation', { name: 'Rooms', exact: true })
      .getByRole('button', { name: room.name, exact: true })
      .click()
    await maya.page
      .getByRole('textbox', { name: `Message #${channel.name}`, exact: true })
      .fill('Quiet update for everyone')
    await maya.page.keyboard.press('Enter')
    await expect(ada.page).toHaveTitle('• Huddle UI')
    expect(await ada.page.evaluate(() => window.notifyProbe.sent.length)).toBe(0)
    expect(await ada.page.evaluate(() => window.notifyProbe.sounds)).toBe(0)
    expect(await ada.page.evaluate(() => window.notifyProbe.badges.at(-1))).toBe(0)

    // 2. @mention in channel while Ada is unfocused: popup + sound + (1) title + badge 1.
    await maya.page
      .getByRole('textbox', { name: `Message #${channel.name}`, exact: true })
      .fill(`Hey @${ada.name} can you look?`)
    await maya.page.keyboard.press('Enter')
    await expect(ada.page).toHaveTitle('(1) Huddle UI')
    await expect.poll(() => ada.page.evaluate(() => window.notifyProbe.sent.length)).toBe(1)
    expect(await ada.page.evaluate(() => window.notifyProbe.sent[0])).toMatchObject({
      title: `#${channel.name} · ${room.name}`,
      body: `${maya.name}: Hey @${ada.name} can you look?`,
      tag: `channel:${channel.id}`,
    })
    expect(await ada.page.evaluate(() => window.notifyProbe.sounds)).toBe(1)
    expect(await ada.page.evaluate(() => window.notifyProbe.badges.at(-1))).toBe(1)

    // 3. Direct message from Maya while Ada has Settings open & unfocused: popup + (2) title.
    await ada.page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(settings(ada.page)).toBeVisible()

    await maya.page
      .getByRole('navigation', { name: 'Rooms', exact: true })
      .getByRole('button', { name: 'Home', exact: true })
      .click()
    await maya.page.getByRole('button', { name: 'New message', exact: true }).first().click()
    await maya.page
      .getByRole('dialog', { name: 'New message', exact: true })
      .getByRole('option', { name: ada.name, exact: true })
      .click()
    await maya.page
      .getByRole('textbox', { name: `Message @${ada.name}`, exact: true })
      .fill('Dinner at 7?')
    await maya.page.keyboard.press('Enter')

    await expect(ada.page).toHaveTitle('(2) Huddle UI')
    await expect.poll(() => ada.page.evaluate(() => window.notifyProbe.sent.length)).toBe(2)
    const dmAlert = await ada.page.evaluate(() => window.notifyProbe.sent[1])
    expect(dmAlert).toMatchObject({
      title: maya.name,
      body: 'Dinner at 7?',
    })

    // 4. Clicking the DM notification closes Settings, opens the DM, and clears its unread count.
    await ada.page.evaluate((id) => {
      window.notifyProbe.focused = true
      window.notifyProbe.click(id)
    }, dmAlert.id)
    await expect(settings(ada.page)).toHaveCount(0)
    await expect(ada.page.getByText('Dinner at 7?')).toBeVisible()
    await expect(ada.page).toHaveTitle('(1) Huddle UI')

    // 5. While focused on the open DM thread, another message from Maya produces no popup or sound.
    const soundsBefore = await ada.page.evaluate(() => window.notifyProbe.sounds)
    const sentBefore = await ada.page.evaluate(() => window.notifyProbe.sent.length)
    await maya.page
      .getByRole('textbox', { name: `Message @${ada.name}`, exact: true })
      .fill('Still looking right here')
    await maya.page.keyboard.press('Enter')
    await expect(ada.page.getByText('Still looking right here')).toBeVisible()
    expect(await ada.page.evaluate(() => window.notifyProbe.sent.length)).toBe(sentBefore)
    expect(await ada.page.evaluate(() => window.notifyProbe.sounds)).toBe(soundsBefore)

    // 6. Deafen silences sound while still showing desktop notification when unfocused.
    await ada.page.getByRole('button', { name: 'Deafen', exact: true }).click()
    await ada.page.evaluate(() => {
      window.notifyProbe.focused = false
    })
    await maya.page
      .getByRole('textbox', { name: `Message @${ada.name}`, exact: true })
      .fill('Ping while deafened')
    await maya.page.keyboard.press('Enter')
    await expect
      .poll(() => ada.page.evaluate(() => window.notifyProbe.sent.length))
      .toBe(sentBefore + 1)
    expect(await ada.page.evaluate(() => window.notifyProbe.sent.at(-1))).toMatchObject({
      body: 'Ping while deafened',
      silent: true,
    })
    expect(await ada.page.evaluate(() => window.notifyProbe.sounds)).toBe(soundsBefore)

    // 7. Switching channel alerts to "All messages" alerts on plain channel chatter, and turning off Unread badge clears the title.
    await ada.page.evaluate(() => {
      window.notifyProbe.focused = true
    })
    await openNotifications(ada.page)
    await settings(ada.page)
      .getByRole('radio', { name: /All messages/ })
      .check()
    await ada.page.keyboard.press('Escape')
    await ada.page.evaluate(() => {
      window.notifyProbe.focused = false
    })
    const beforeAll = await ada.page.evaluate(() => window.notifyProbe.sent.length)
    await maya.page
      .getByRole('navigation', { name: 'Rooms', exact: true })
      .getByRole('button', { name: room.name, exact: true })
      .click()
    await maya.page
      .getByRole('textbox', { name: `Message #${channel.name}`, exact: true })
      .fill('All messages mode catches this')
    await maya.page.keyboard.press('Enter')
    await expect
      .poll(() => ada.page.evaluate(() => window.notifyProbe.sent.length))
      .toBe(beforeAll + 1)
    expect(await ada.page.evaluate(() => window.notifyProbe.sent.at(-1))).toMatchObject({
      title: `#${channel.name} · ${room.name}`,
      body: `${maya.name}: All messages mode catches this`,
    })

    await ada.page.evaluate(() => {
      window.notifyProbe.focused = true
    })
    await openNotifications(ada.page)
    await settings(ada.page).getByRole('switch', { name: 'Unread badge' }).click()
    await expect(ada.page).toHaveTitle('Huddle UI')
    expect(await ada.page.evaluate(() => window.notifyProbe.badges.at(-1))).toBe(0)
  } finally {
    await Promise.all([ada.context.close(), maya.context.close()])
  }
})
