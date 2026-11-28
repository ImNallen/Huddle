import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { ArrowUp, Copy, Pencil, PhoneMissed, Plus, Smile, SmilePlus } from 'lucide-react'
import {
  emojiCatalog,
  type Avatar as AvatarValue,
  type Me,
  type MessageContent,
  type MissedCall,
  type UserId,
} from '@huddle/contracts'
import { errorText, type Transport } from './transport'
import { RequestError } from './connection'
import {
  threadKey,
  type Pending,
  type Thread,
  type ThreadMessage,
  type useServer,
} from './useServer'
import { Avatar } from './Avatar'
import { Mentions, clock } from './Badges'
import { MessageReactions, reacted, type ReactionControl } from './MessageReactions'
import { Emoji } from './Emoji'
import { Overlay } from './primitives'
import { EmojiPicker } from './EmojiPicker'
import { GifMessage } from './gifs/GifMessage'
import { GifPicker } from './gifs/GifPicker'

type Author = { id: string; name: string; avatar?: AvatarValue | null }
type MessageRow = {
  kind: 'message'
  key: string
  continued: boolean
  author: Author
  at: string
  content: MessageContent
  pending: Pending | null
  message: ThreadMessage | null
}
type CallRow = { kind: 'missed-call'; key: string; at: string; callerName: string }
type Row = { kind: 'day'; key: string; label: string } | CallRow | MessageRow

type Editor =
  | { kind: 'closed' }
  | ({
      message: ThreadMessage
      threadKey: string
      text: string
      retryId: string
    } & { kind: 'editing' | 'saving' | 'failed' | 'conflict' })

// The long-pressed message, and where it sat when pressed so its lifted copy can start there.
type Actions = { messageId: ThreadMessage['id']; top: number } | null
type Press = { x: number; y: number; timer: number }

const groupWindow = 7 * 60 * 1000
const longPressMs = 450
const pressSlop = 10
const quickReactions = ['👍', '❤️', '😂', '🎉', '🙌', '✨']
const atEndTolerance = 2
const layoutOf = (view: HTMLElement) => `${view.scrollHeight}x${view.clientHeight}`

function rows(
  messages: ThreadMessage[],
  pending: Pending[],
  missedCalls: MissedCall[],
  me: Author,
  now: string,
  day: (at: string) => string,
): Row[] {
  const entries: (MessageRow | CallRow)[] = messages.map(
    (message): MessageRow => ({
      kind: 'message',
      continued: false,
      key: message.id,
      author: { id: message.authorId, name: message.authorName, avatar: message.authorAvatar },
      at: message.createdAt,
      content: message.content,
      pending: null,
      message,
    }),
  )
  if (missedCalls.length) {
    for (const call of missedCalls)
      entries.push({
        kind: 'missed-call',
        key: `call:${call.id}`,
        at: call.at,
        callerName: call.callerName,
      })
    entries.sort((a, b) => a.at.localeCompare(b.at))
  }
  entries.push(
    ...pending.map(
      (message): MessageRow => ({
        kind: 'message',
        continued: false,
        key: message.retryId,
        author: me,
        at: now,
        content: message.content,
        pending: message,
        message: null,
      }),
    ),
  )
  return entries.flatMap((entry, index): Row[] => {
    const previous = entries[index - 1]
    const label = day(entry.at)
    const sameDay = previous !== undefined && day(previous.at) === label
    const continued =
      sameDay &&
      previous.kind === 'message' &&
      entry.kind === 'message' &&
      previous.author.id === entry.author.id &&
      Date.parse(entry.at) - Date.parse(previous.at) <= groupWindow
    const message = entry.kind === 'message' ? { ...entry, continued } : entry
    return sameDay ? [message] : [{ kind: 'day', key: `day:${entry.key}`, label }, message]
  })
}
function day(createdAt: string) {
  const date = new Date(createdAt)
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (date.toDateString() === today.toDateString())
    return `Today, ${date.toLocaleDateString([], { month: 'long', day: 'numeric' })}`
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
}
function TimeSlot({ row }: { row: MessageRow }) {
  if (row.pending) return <span>{row.pending.kind === 'sending' ? 'Sending…' : 'Not sent'}</span>
  return (
    <time dateTime={row.at} title={new Date(row.at).toLocaleString()}>
      {clock(row.at)}
    </time>
  )
}
export function Transcript({
  client,
  me,
  thread,
  label,
  placeholder = label,
  topbar,
  welcome,
  emptyWelcome,
  missedCalls = [],
  callBack,
  sync,
  closed,
}: {
  client: Transport
  me: Me
  thread: Thread
  label: string
  placeholder?: string
  topbar: ReactNode
  welcome: ReactNode
  missedCalls?: MissedCall[]
  callBack?: ReactNode
  emptyWelcome?: ReactNode
  sync: ReturnType<typeof useServer>
  closed?: string
}) {
  const [editor, setEditor] = useState<Editor>({ kind: 'closed' })
  const [actions, setActions] = useState<Actions>(null)
  const press = useRef<Press | null>(null)
  const reactionControl = useRef<ReactionControl>(null)
  const invoker = useRef<HTMLElement | null>(null)
  const [more, setMore] = useState(true)
  const [error, setError] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const composer = useRef<HTMLFormElement>(null)
  const atEnd = useRef(true)
  const measured = useRef('')
  const key = threadKey(thread)
  const draft = sync.draft(thread)
  const onDraft = (value: string) => sync.setDraft(thread, value)
  useEffect(() => {
    setEditor({ kind: 'closed' })
    setActions(null)
  }, [key, me.user.id, client])
  useEffect(() => () => cancelPress(), [])
  function editable(message: ThreadMessage | null) {
    return message && message.authorId === me.user.id && message.content.kind === 'text'
      ? { message, text: message.content.body }
      : null
  }
  function openEditor(
    { message, text }: { message: ThreadMessage; text: string },
    returnFocus: HTMLElement | null,
  ) {
    invoker.current = returnFocus
    setEditor({ kind: 'editing', message, threadKey: key, text, retryId: crypto.randomUUID() })
  }
  function closeEditor() {
    setEditor({ kind: 'closed' })
    requestAnimationFrame(() => invoker.current?.isConnected && invoker.current.focus())
  }
  async function saveEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      editor.kind === 'closed' ||
      editor.kind === 'saving' ||
      editor.kind === 'conflict' ||
      !editor.text.trim()
    )
      return
    const saving: Editor = { ...editor, kind: 'saving' }
    setEditor(saving)
    try {
      await sync.edit(saving.message, saving.text.trim(), saving.retryId, saving.message.revision)
      setEditor((current) => {
        if (current !== saving) return current
        requestAnimationFrame(() => invoker.current?.isConnected && invoker.current.focus())
        return { kind: 'closed' }
      })
    } catch (failure) {
      setEditor((current) =>
        current === saving
          ? {
              ...saving,
              kind:
                failure instanceof RequestError && failure.status === 409 ? 'conflict' : 'failed',
            }
          : current,
      )
    }
  }
  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer)
    press.current = null
  }
  function hasActions(row: MessageRow) {
    return !!row.message && (row.content.kind === 'text' || !closed)
  }
  function startPress(row: MessageRow, event: PointerEvent<HTMLElement>) {
    cancelPress()
    if (event.pointerType !== 'touch' || !row.message || !hasActions(row)) return
    if ((event.target as Element).closest('button, a, form')) return
    const article = event.currentTarget
    const messageId = row.message.id
    press.current = {
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        press.current = null
        setActions({ messageId, top: article.getBoundingClientRect().top })
      }, longPressMs),
    }
  }
  function movePress(event: PointerEvent<HTMLElement>) {
    const start = press.current
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > pressSlop)
      cancelPress()
  }
  const messages = sync.messages.filter((message) => threadKey(message.thread) === key)
  const pending = sync.pending.filter((message) => threadKey(message.thread) === key)
  const isEmpty =
    sync.historyState === 'ready' && !messages.length && !pending.length && !missedCalls.length
  const photo = client.photo?.bind(client)
  function keepAtEnd() {
    const view = scroller.current
    if (!view) return
    if (atEnd.current) view.scrollTop = view.scrollHeight
    measured.current = layoutOf(view)
  }
  useLayoutEffect(keepAtEnd, [messages.length, pending.length, missedCalls.length])
  useEffect(() => {
    const view = scroller.current
    if (!view?.firstElementChild) return
    const observer = new ResizeObserver(keepAtEnd)
    observer.observe(view)
    observer.observe(view.firstElementChild)
    return () => observer.disconnect()
  }, [])
  function insert(text: string) {
    const field = input.current
    const start = field?.selectionStart ?? draft.length
    const end = field?.selectionEnd ?? start
    const next = `${draft.slice(0, start)}${text}${draft.slice(end)}`
    if (next.length > 8000) return
    onDraft(next)
    requestAnimationFrame(() => {
      field?.focus()
      field?.setSelectionRange(start + text.length, start + text.length)
    })
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const body = draft.trim()
    if (!body) return
    atEnd.current = true
    void sync.send({ retryId: crypto.randomUUID(), thread, content: { kind: 'text', body } })
    onDraft('')
  }
  const acting = actions && messages.find((message) => message.id === actions.messageId)
  const sheetOpen = !!acting
  const { cover } = sync
  useEffect(() => {
    if (!sheetOpen) return
    cover(true)
    return () => cover(false)
  }, [sheetOpen, cover])
  async function older() {
    try {
      setMore((await sync.older()) === 100)
    } catch (failure) {
      setError(errorText(failure))
    }
  }
  async function olderCalls() {
    const oldest = missedCalls[0]
    if (!oldest) return
    try {
      await sync.earlierMissedCalls(oldest)
      setError('')
    } catch (failure) {
      setError(errorText(failure))
    }
  }
  const transcript = rows(messages, pending, missedCalls, me.user, new Date().toISOString(), day)
  return (
    <main className="main">
      {topbar}
      <div
        className="scroll"
        ref={scroller}
        onScroll={({ currentTarget: view }) => {
          // A resize clamps or anchors the scroll position too. Only a scroll in a settled layout is
          // the reader moving, and the resize observer handles the rest.
          if (layoutOf(view) !== measured.current) return
          atEnd.current = view.scrollHeight - view.scrollTop - view.clientHeight <= atEndTolerance
        }}
      >
        <div className="thread">
          <section className="channel-welcome">
            {isEmpty && emptyWelcome ? emptyWelcome : welcome}
          </section>
          {sync.connection === 'Offline · reconnecting' && (
            <div className="thread-state" role="status">
              <strong>Reconnecting…</strong>
              <p>
                The conversation stays here while Huddle reconnects. Your draft stays in the
                composer.
              </p>
            </div>
          )}
          {sync.historyState === 'loading' && (
            <p className="thread-state" role="status">
              Loading conversation…
            </p>
          )}
          {sync.historyState === 'failed' && (
            <div className="thread-state" role="alert">
              <strong>Couldn’t load messages</strong>
              <p>Your conversation is still here. Try loading the messages again.</p>
              <p>{sync.historyError}</p>
              <button className="button small" onClick={sync.retry}>
                Try again
              </button>
            </div>
          )}
          {missedCalls[0]?.hasEarlier && (
            <button className="button older" onClick={() => void olderCalls()}>
              Load earlier calls
            </button>
          )}
          {messages.length >= 100 && more && (
            <button className="button older" onClick={() => void older()}>
              Load earlier messages
            </button>
          )}
          {sync.queueError && (
            <p role="alert" className="form-error thread-note">
              {sync.queueError}
            </p>
          )}
          {error && (
            <p role="alert" className="form-error thread-note">
              {error}
            </p>
          )}
          {transcript.map((row) =>
            row.kind === 'day' ? (
              <div className="day-divider" key={row.key}>
                <span>{row.label}</span>
              </div>
            ) : row.kind === 'missed-call' ? (
              <article className="missed-call-entry" key={row.key}>
                <PhoneMissed size={18} aria-hidden="true" />
                <strong>Missed call from {row.callerName}</strong>
                <time dateTime={row.at} title={new Date(row.at).toLocaleString()}>
                  {clock(row.at)}
                </time>
                {callBack}
              </article>
            ) : (
              <article
                key={row.key}
                className={`message ${row.continued ? 'continued' : ''} ${row.pending?.kind ?? ''}`}
                data-lifted={acting?.id === row.key || undefined}
                onPointerDown={(event) => startPress(row, event)}
                onPointerMove={movePress}
                onPointerUp={cancelPress}
                onPointerCancel={cancelPress}
                onContextMenu={(event) => {
                  // A touch long press also fires contextmenu on Android; a mouse keeps the
                  // browser's menu and its text selection.
                  const touch =
                    (event.nativeEvent as globalThis.PointerEvent).pointerType === 'touch' ||
                    press.current !== null
                  if (!touch || !row.message || !hasActions(row)) return
                  event.preventDefault()
                  cancelPress()
                  setActions({
                    messageId: row.message.id,
                    top: event.currentTarget.getBoundingClientRect().top,
                  })
                }}
                onDoubleClick={(event) => {
                  const target = editable(row.message)
                  if (!target) return
                  if (editor.kind !== 'closed' && editor.message.id === row.key) return
                  if ((event.target as Element).closest('form, button')) return
                  openEditor(target, input.current)
                }}
              >
                {row.continued ? (
                  <span className="message-gutter">
                    <TimeSlot row={row} />
                  </span>
                ) : (
                  <>
                    <span className="message-avatar">
                      <Avatar
                        avatar={row.author.avatar}
                        name={row.author.name}
                        photo={photo}
                        size={36}
                      />
                    </span>
                    <div className="message-meta">
                      <strong>{row.author.name}</strong>
                      <TimeSlot row={row} />
                    </div>
                  </>
                )}
                {editor.kind !== 'closed' &&
                editor.threadKey === key &&
                editor.message.id === row.key ? (
                  <form
                    className="message-editor"
                    onSubmit={(event) => void saveEdit(event)}
                    aria-label="Edit message"
                    aria-busy={editor.kind === 'saving'}
                    data-state={editor.kind}
                    data-empty={!editor.text.trim()}
                  >
                    <label className="sr-only" htmlFor="edit-message">
                      Edit message
                    </label>
                    <textarea
                      id="edit-message"
                      autoFocus
                      rows={3}
                      maxLength={8000}
                      placeholder="Edit your message"
                      aria-describedby={
                        editor.kind === 'failed' || editor.kind === 'conflict'
                          ? 'edit-message-feedback edit-message-help'
                          : 'edit-message-help'
                      }
                      value={editor.text}
                      readOnly={editor.kind === 'saving'}
                      onChange={(event) => {
                        const text = event.target.value
                        setEditor({
                          ...editor,
                          kind: editor.kind === 'conflict' ? 'conflict' : 'editing',
                          text,
                          retryId:
                            text.trim() === editor.text.trim()
                              ? editor.retryId
                              : crypto.randomUUID(),
                        })
                      }}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          closeEditor()
                        }
                        if (event.key === 'Enter' && !event.shiftKey) {
                          event.preventDefault()
                          event.currentTarget.form?.requestSubmit()
                        }
                      }}
                    />
                    {(editor.kind === 'failed' || editor.kind === 'conflict') && (
                      <p id="edit-message-feedback" role="alert" className="form-error">
                        {editor.kind === 'conflict'
                          ? 'This message changed elsewhere. Cancel, then edit the latest version.'
                          : 'Couldn’t save your changes. Your edit is still here.'}
                      </p>
                    )}
                    <div className="message-edit-actions">
                      <span id="edit-message-help">
                        {editor.kind === 'saving'
                          ? 'Saving your changes…'
                          : !editor.text.trim()
                            ? 'Enter a message to save.'
                            : 'Enter to save · Shift+Enter for a new line'}
                      </span>
                      <button type="button" className="button small" onClick={closeEditor}>
                        Cancel
                      </button>
                      <button
                        className="button small primary"
                        disabled={
                          editor.kind === 'saving' ||
                          editor.kind === 'conflict' ||
                          !editor.text.trim()
                        }
                      >
                        {editor.kind === 'saving' ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                  </form>
                ) : row.content.kind === 'text' ? (
                  <p className="message-body">
                    <Mentions text={row.content.body} />
                    {row.message?.editedAt && (
                      <time
                        className="message-edited"
                        dateTime={row.message.editedAt}
                        title={`Edited ${new Date(row.message.editedAt).toLocaleString()}`}
                      >
                        {' '}
                        (edited)
                      </time>
                    )}
                  </p>
                ) : (
                  <GifMessage gif={row.content.gif} />
                )}
                {row.message && (
                  <MessageReactions
                    key={`${me.user.id}:${key}:${row.message.id}`}
                    ref={acting?.id === row.message.id ? reactionControl : undefined}
                    message={row.message}
                    userId={me.user.id}
                    photo={photo}
                    closed={!!closed}
                    react={sync.react}
                  />
                )}
                {editable(row.message) && (
                  <button
                    type="button"
                    className="message-edit button small"
                    hidden={editor.kind !== 'closed' && editor.message.id === row.key}
                    aria-label="Edit message"
                    onClick={(event) => {
                      const target = editable(row.message)
                      if (target) openEditor(target, event.currentTarget)
                    }}
                  >
                    Edit
                  </button>
                )}
                {row.pending?.kind === 'failed' && (
                  <div className="message-retry" role="alert">
                    <span>
                      {row.content.kind === 'text'
                        ? 'Couldn’t send this message.'
                        : 'Couldn’t send this GIF.'}
                      <span className="message-retry-detail">{row.pending.error}</span>
                    </span>
                    <button
                      className="button small"
                      onClick={() => row.pending && void sync.send(row.pending)}
                    >
                      {row.content.kind === 'text' ? 'Retry' : 'Try again'}
                    </button>
                    {row.content.kind === 'gif' && (
                      <button
                        className="button small"
                        onClick={() => row.pending && sync.discard(row.pending)}
                      >
                        Discard
                      </button>
                    )}
                  </div>
                )}
              </article>
            ),
          )}
        </div>
      </div>
      {closed ? (
        <p className="composer composer-closed" role="status">
          {closed}
        </p>
      ) : (
        <form ref={composer} className="composer" onSubmit={submit}>
          <label className="sr-only" htmlFor="message">
            {label}
          </label>
          <textarea
            ref={input}
            id="message"
            rows={1}
            maxLength={8000}
            value={draft}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }
            }}
            placeholder={placeholder}
          />
          <div className="composer-actions">
            <button
              type="button"
              className="composer-tool"
              aria-label="Add mention"
              data-tooltip="Add mention"
              onClick={() => insert('@')}
            >
              <Plus size={18} />
            </button>
            <button
              type="button"
              className="composer-tool"
              aria-label="Add emoji"
              data-tooltip="Add emoji"
              popoverTarget="composer-emoji"
            >
              <Smile size={18} />
            </button>
            <EmojiPicker onInsert={insert} anchorRef={composer} gifs={!!sync.gifs} />
            {sync.gifs && (
              <>
                <button
                  type="button"
                  className="composer-tool composer-gif"
                  aria-label="Add GIF"
                  data-tooltip="Add GIF"
                  popoverTarget="composer-gif"
                >
                  <span className="gif-glyph" aria-hidden="true">
                    GIF
                  </span>
                </button>
                <GifPicker
                  settings={sync.gifs}
                  anchorRef={composer}
                  returnFocus={input}
                  onPick={(gif) => {
                    atEnd.current = true
                    void sync.send({
                      retryId: crypto.randomUUID(),
                      thread,
                      content: { kind: 'gif', gif },
                    })
                  }}
                />
              </>
            )}
            <button
              className="composer-send"
              aria-label="Send message"
              data-tooltip="Send message"
              disabled={!draft.trim()}
            >
              <ArrowUp size={18} />
            </button>
          </div>
        </form>
      )}
      {acting && actions && (
        <MessageActions
          message={acting}
          top={actions.top}
          userId={me.user.id}
          photo={photo}
          canReact={!closed}
          onReact={(emoji) => {
            reactionControl.current?.toggle(emoji)
            setActions(null)
          }}
          onMore={() => {
            const control = reactionControl.current
            setActions(null)
            requestAnimationFrame(() => control?.more())
          }}
          onEdit={
            editable(acting)
              ? () => {
                  const target = editable(acting)
                  setActions(null)
                  if (target) openEditor(target, input.current)
                }
              : undefined
          }
          onClose={() => setActions(null)}
        />
      )}
    </main>
  )
}

function MessageActions({
  message,
  top,
  userId,
  photo,
  canReact,
  onReact,
  onMore,
  onEdit,
  onClose,
}: {
  message: ThreadMessage
  top: number
  userId: UserId
  photo?: Transport['photo']
  canReact: boolean
  onReact: (emoji: string) => void
  onMore: () => void
  onEdit?: () => void
  onClose: () => void
}) {
  const title = useId()
  const lifted = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const pressedOutside = useRef(false)
  const [copy, setCopy] = useState<'idle' | 'failed'>('idle')
  const content = message.content
  useLayoutEffect(() => {
    const card = lifted.current
    const panel = sheet.current
    if (!card || !panel) return
    const limit = panel.getBoundingClientRect().top - card.offsetHeight - 12
    card.style.top = `${Math.max(16, Math.min(top, limit))}px`
  }, [top])
  const outside = (target: EventTarget) => !sheet.current?.contains(target as Node)
  return (
    <Overlay className="message-actions" labelledBy={title} onClose={onClose}>
      <div
        className="message-actions-layer"
        onPointerDown={(event) => {
          pressedOutside.current = outside(event.target)
        }}
        onClick={(event) => {
          if (pressedOutside.current && outside(event.target)) onClose()
        }}
      >
        <div className="message-lifted" ref={lifted}>
          <Avatar avatar={message.authorAvatar} name={message.authorName} photo={photo} size={36} />
          <div>
            <div className="message-meta">
              <strong>{message.authorName}</strong>
              <time dateTime={message.createdAt}>{clock(message.createdAt)}</time>
            </div>
            {content.kind === 'text' ? (
              <p className="message-body">
                <Mentions text={content.body} />
              </p>
            ) : (
              <GifMessage gif={content.gif} />
            )}
          </div>
        </div>
        <div className="message-actions-sheet" ref={sheet}>
          <h2 id={title} className="sr-only">
            Message actions
          </h2>
          {canReact && (
            <div className="quick-reactions" role="group" aria-label="Quick reactions">
              {quickReactions.map((emoji) => {
                const name = emojiCatalog.find(([symbol]) => symbol === emoji)?.[1] ?? emoji
                return (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={`React with ${name.toLowerCase()}`}
                    aria-pressed={reacted(message, emoji, userId)}
                    onClick={() => onReact(emoji)}
                  >
                    <Emoji symbol={emoji} />
                  </button>
                )
              })}
              <button
                type="button"
                className="quick-more"
                aria-label="More reactions"
                onClick={onMore}
              >
                <SmilePlus size={20} aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="message-actions-list">
            {onEdit && (
              <button type="button" onClick={onEdit}>
                <Pencil size={20} aria-hidden="true" />
                Edit message
              </button>
            )}
            {content.kind === 'text' && (
              <button
                type="button"
                aria-live="polite"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(content.body)
                    onClose()
                  } catch {
                    setCopy('failed')
                  }
                }}
              >
                <Copy size={20} aria-hidden="true" />
                {copy === 'failed' ? 'Copy failed' : 'Copy text'}
              </button>
            )}
          </div>
        </div>
      </div>
    </Overlay>
  )
}
