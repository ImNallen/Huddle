import { Admission, ChannelId, ConversationId, GifRef, GroupId, RoomId } from '@huddle/contracts'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_STORAGE_KEY,
  alertTag,
  badgeSummary,
  decideAlert,
  formatAlert,
  formatCallAlert,
  notificationsSummaryLabel,
  parseNotificationSettings,
  previewText,
  shouldNotifyForAlert,
  updateNotificationSettings,
  notificationSettings,
  type IncomingAlert,
  type NotificationSettings,
} from './notificationSettings'
import type { Activity } from './useServer'

const failures: string[] = []
let checks = 0
function expect(ok: boolean, message: string) {
  checks++
  if (!ok) failures.push(message)
}
function equal(actual: unknown, wanted: unknown, message: string) {
  const [got, want] = [JSON.stringify(actual), JSON.stringify(wanted)]
  expect(got === want, `${message}: got ${got}, wanted ${want}`)
}

const channelId = ChannelId.parse('8a4f6b2c-1d3e-4f5a-9b7c-2e1d0f9a8b77')
const roomId = RoomId.parse('3a4f6b2c-1d3e-4f5a-9b7c-2e1d0f9a8b11')
const conversationId = ConversationId.parse('1e2d3c4b-5a69-4788-9a0b-1c2d3e4f5a66')
const groupId = GroupId.parse('9f8e7d6c-5b4a-4392-8a1b-0c9d8e7f6a55')
const admission = Admission.parse('4')

const gif = GifRef.parse({
  slug: 'high-five',
  title: 'High five',
  width: 498,
  height: 280,
  animated: 'https://static.klipy.com/ii/high-five/md.webp',
  still: 'https://static1.klipy.com/ii/high-five/md.jpg',
})

function checkStorage() {
  equal(
    parseNotificationSettings(null),
    DEFAULT_NOTIFICATION_SETTINGS,
    'missing storage uses defaults',
  )
  equal(
    parseNotificationSettings('not json'),
    DEFAULT_NOTIFICATION_SETTINGS,
    'corrupt JSON uses defaults',
  )
  equal(
    parseNotificationSettings(
      JSON.stringify({ desktop: false, channels: 'bogus', sounds: 'nope' }),
    ),
    { ...DEFAULT_NOTIFICATION_SETTINGS, desktop: false },
    'one bad field falls back without dropping valid siblings',
  )
  const store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    },
  })
  updateNotificationSettings({ channels: 'all', sounds: false })
  equal(
    notificationSettings(),
    { ...DEFAULT_NOTIFICATION_SETTINGS, channels: 'all', sounds: false },
    'updating settings commits to memory',
  )
  equal(
    JSON.parse(store.get(NOTIFICATION_STORAGE_KEY) ?? '{}'),
    { ...DEFAULT_NOTIFICATION_SETTINGS, channels: 'all', sounds: false },
    'updating settings persists to localStorage',
  )
  updateNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS)
}

function checkDecisions() {
  const mention: IncomingAlert = {
    kind: 'channel',
    channelId,
    roomId,
    channelName: 'general',
    roomName: 'The studio',
    authorName: 'Maya',
    preview: 'Hey @Adam',
    mentioned: true,
    cursor: '10',
  }
  const chatter: IncomingAlert = { ...mention, mentioned: false, preview: 'Just checking in' }
  const dm: IncomingAlert = {
    kind: 'direct',
    conversationId,
    authorName: 'Maya',
    preview: 'Dinner at 7?',
    cursor: '11',
  }
  const group: IncomingAlert = {
    kind: 'group',
    thread: { kind: 'group', id: groupId, admission },
    groupName: 'Weekend plans',
    authorName: 'Maya',
    preview: 'See you there',
    cursor: '12',
  }

  expect(
    shouldNotifyForAlert(mention, DEFAULT_NOTIFICATION_SETTINGS),
    'mention notifies by default',
  )
  expect(
    !shouldNotifyForAlert(chatter, DEFAULT_NOTIFICATION_SETTINGS),
    'plain channel chatter stays quiet under mentions',
  )
  expect(
    shouldNotifyForAlert(chatter, { ...DEFAULT_NOTIFICATION_SETTINGS, channels: 'all' }),
    'chatter notifies under all',
  )
  expect(
    !shouldNotifyForAlert(mention, { ...DEFAULT_NOTIFICATION_SETTINGS, channels: 'off' }),
    'mentions stay quiet under off',
  )
  expect(shouldNotifyForAlert(dm, DEFAULT_NOTIFICATION_SETTINGS), 'DMs notify by default')
  expect(shouldNotifyForAlert(group, DEFAULT_NOTIFICATION_SETTINGS), 'groups notify by default')
  expect(
    !shouldNotifyForAlert(dm, { ...DEFAULT_NOTIFICATION_SETTINGS, directs: false }),
    'DMs obey directs toggle',
  )
  expect(
    !shouldNotifyForAlert(group, { ...DEFAULT_NOTIFICATION_SETTINGS, directs: false }),
    'groups obey directs toggle',
  )

  equal(
    decideAlert(dm, DEFAULT_NOTIFICATION_SETTINGS, {
      focused: true,
      viewingSameThread: true,
      covered: false,
      deafened: false,
    }),
    { desktop: false, sound: null },
    'actively viewing the same thread suppresses sound and desktop alert',
  )
  equal(
    decideAlert(dm, DEFAULT_NOTIFICATION_SETTINGS, {
      focused: true,
      viewingSameThread: true,
      covered: true,
      deafened: false,
    }),
    { desktop: false, sound: 'direct' },
    'covered window still plays sound when focused, without popping OS banner over the app',
  )
  equal(
    decideAlert(dm, DEFAULT_NOTIFICATION_SETTINGS, {
      focused: true,
      viewingSameThread: false,
      covered: false,
      deafened: false,
    }),
    { desktop: false, sound: 'direct' },
    'another thread while focused plays sound without OS popup',
  )
  equal(
    decideAlert(dm, DEFAULT_NOTIFICATION_SETTINGS, {
      focused: false,
      viewingSameThread: true,
      covered: false,
      deafened: false,
    }),
    { desktop: true, sound: 'direct' },
    'unfocused window fires both desktop alert and sound even on the same thread',
  )
  equal(
    decideAlert(mention, DEFAULT_NOTIFICATION_SETTINGS, {
      focused: false,
      viewingSameThread: false,
      covered: false,
      deafened: true,
    }),
    { desktop: true, sound: null },
    'deafened silences sound while keeping desktop notification',
  )
}

function checkFormatting() {
  equal(
    previewText({ body: 'Hello\n   world  ', gif: null }),
    'Hello world',
    'preview collapses whitespace',
  )
  equal(previewText({ body: 'GIF · High five', gif }), 'GIF · High five', 'GIF preview shows label')
  equal(
    previewText({ body: 'GIF', gif: { ...gif, title: '' } }),
    'GIF',
    'untitled GIF preview is GIF',
  )
  const long = previewText({ body: 'a'.repeat(200), gif: null })
  expect(
    [...long].length === 140 && long.endsWith('…'),
    'long previews truncate to 140 code points',
  )

  const dm: IncomingAlert = {
    kind: 'direct',
    conversationId,
    authorName: 'Maya',
    preview: 'Hello',
    cursor: '1',
  }
  equal(
    formatAlert(dm),
    { title: 'Maya', body: 'Hello', tag: `direct:${conversationId}` },
    'DM format',
  )
  const chan: IncomingAlert = {
    kind: 'channel',
    channelId,
    roomId,
    channelName: 'general',
    roomName: 'The studio',
    authorName: 'Maya',
    preview: 'Hey @Adam',
    mentioned: true,
    cursor: '2',
  }
  equal(
    formatAlert(chan),
    { title: '#general · The studio', body: 'Maya: Hey @Adam', tag: `channel:${channelId}` },
    'channel format',
  )
  equal(alertTag(chan), `channel:${channelId}`, 'tag matches channel thread key')
  equal(
    formatCallAlert('Maya', 'Our place', 'call-1'),
    { title: 'Maya is calling', body: 'Incoming private call on Our place', tag: 'call:call-1' },
    'call alert format',
  )
}

function checkBadges() {
  const unread = new Map<string, Activity>([
    [`channel:${channelId}`, { count: 4, mentions: 1 }],
    [`direct:${conversationId}`, { count: 2, mentions: 0 }],
  ])
  equal(
    badgeSummary('Our place', unread, DEFAULT_NOTIFICATION_SETTINGS, false),
    { count: 3, dot: false, title: '(3) Our place' },
    'mentions mode counts DMs + mentions',
  )
  equal(
    badgeSummary('Our place', unread, { ...DEFAULT_NOTIFICATION_SETTINGS, channels: 'all' }, false),
    { count: 6, dot: false, title: '(6) Our place' },
    'all mode counts DMs + all channel unreads',
  )
  equal(
    badgeSummary(
      'Our place',
      new Map([[`channel:${channelId}`, { count: 3, mentions: 0 }]]),
      DEFAULT_NOTIFICATION_SETTINGS,
      false,
    ),
    { count: 0, dot: true, title: '• Our place' },
    'non-mention channel unreads show a subtle dot in the title with badge count 0',
  )
  equal(
    badgeSummary('Our place', new Map(), DEFAULT_NOTIFICATION_SETTINGS, true),
    { count: 1, dot: false, title: '(1) Our place' },
    'an incoming call adds 1 to the badge',
  )
  equal(
    badgeSummary('Our place', unread, { ...DEFAULT_NOTIFICATION_SETTINGS, badge: false }, true),
    { count: 0, dot: false, title: 'Our place' },
    'disabling badge clears count and title prefix',
  )
  const off: NotificationSettings = {
    desktop: false,
    sounds: false,
    badge: false,
    directs: true,
    channels: 'mentions',
    calls: true,
  }
  equal(notificationsSummaryLabel(DEFAULT_NOTIFICATION_SETTINGS), 'On', 'default summary is On')
  equal(notificationsSummaryLabel(off), 'Off', 'all deliveries off reads Off')
  equal(
    notificationsSummaryLabel({ ...DEFAULT_NOTIFICATION_SETTINGS, desktop: false }),
    'Sounds',
    'sounds without desktop reads Sounds',
  )
}

checkStorage()
checkDecisions()
checkFormatting()
checkBadges()

if (failures.length) {
  console.error(`Notifications check failed, ${failures.length} of ${checks}:`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(`Notifications check passed, ${checks} checks.`)
