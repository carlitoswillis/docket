import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Docket, Field, Item, View } from '../types'
import { docket as cli, parse, stamp } from './cli'
import type { Ran } from './cli'

const PANE = 'docket'
const TITLE = 'Docket'
const POLL_MS = 1000
// Read in full this often even when the file looks unchanged.
const FULL_READ_EVERY = 10
// Only matters where Docket's own Claude Code hooks are not installed.
const HEARTBEAT_MS = 45_000
const ERROR_MS = 8000
const REDRAW_MS = 60
// A burst of clicks becomes one message: wait for a pause, but not for long.
const PAUSE_MS = 5000
const PAUSE_AT_MOST_MS = 10_000

const EMPTY: View = { session: null, docket: null, error: null, field: null, focused: null, isPaneShown: false, isQuiet: false }
const view = atom({ plugin: 'docket', key: 'view' } as const, EMPTY, { shape: 'view-4' })

const MARK = { open: '○', doing: '◐', done: '✓' } as const
const COLUMNS = 40
const TITLE_LENGTH = 80
const HINTS = ['s start', 'g give', 'e edit', 'a add', 'd drop', 'u undo']
const FIELD_HINTS = {
  add: ['enter add', 'esc back', '@me at the end if it is yours'],
  edit: ['enter save', 'esc back'],
  answer: ['enter answer', 'esc back'],
  comment: ['enter comment', 'esc back'],
} as const
const SUBMIT = { add: 'add', edit: 'save', answer: 'answer', comment: 'comment' } as const
const PLACEHOLDER = { add: 'New item', edit: '', answer: 'Your answer', comment: 'Your comment' } as const
const KEYS = ['up', 'down', 'j', 'k', 'space', 's', 'g', 'e', 'r', 'a', 'd', 'u', 'escape']
const USAGE = 'Usage: /docket, /docket add <text>, /docket goal <text>, /docket done|start|reopen|drop <id>, /docket comment|answer <id> <text>, /docket undo, /docket quiet'

const quietKey = (id: string) => `quiet:${id}`
const rowKey = (id: string) => `item:${id}`
const fieldKey = (field: Field) => `field:${field.n}`

export const summary = (items: readonly Item[], isQuiet = false): string | undefined => {
  const open = items.filter(item => item.state !== 'done')
  if (open.length === 0) return isQuiet ? 'quiet' : undefined
  const mine = open.filter(item => item.owner === 'me').length
  const answered = open.filter(item => item.answer).length
  return [
    `${open.length} open`,
    ...(mine > 0 ? [`${mine} for you`] : []),
    ...(answered > 0 ? [`${answered} answered`] : []),
    ...(isQuiet ? ['quiet'] : []),
  ].join(' · ')
}

/** A question still waiting: Enter on it answers it, where on any other item it ticks. */
const isWaiting = (item: Item) => item.ask && !item.answer && item.state !== 'done'

const hintsFor = (items: readonly Item[], key: string | null): readonly string[] => {
  if (items.length === 0) return ['a add', 'u undo']
  const item = items.find(one => rowKey(one.id) === key)
  if (!item) return ['enter done', ...HINTS]
  if (isWaiting(item)) return ['enter answer', 'space done', ...HINTS]
  const first = item.state === 'done' ? 'enter reopen' : 'enter done'
  return [first, item.ask ? 'r answer' : 'r comment', ...HINTS]
}

// How the pane's own message to Claude begins. It is never a title. Must match
// UPDATE_PREFIX in lib/store.mjs, which this mod cannot import.
const UPDATE = 'Docket update from the owner:'
const isUpdate = (text: string) => text.trimStart().startsWith(UPDATE)

export const message = (lines: string) =>
  `${UPDATE}\n${lines}\n` +
  '(Act on answers, on comments and on new items that are yours. A tick or a rewording is only for you to know. ' +
  'Keep any reply to a line.)'

/** "Book the venue @me" says whose it is; without it the store decides. */
export const addArgs = (raw: string): string[] => {
  const match = raw.trim().match(/^(.*\S)\s+@(me|claude)$/s)
  return ['add', ...(match ? [`--${match[2]}`, '--', match[1]!] : ['--', raw.trim()])]
}

let session: string | null = null
let title: string | null = null
let focused: string | null = null
let field: Field | null = null
let fieldCount = 0
let ticks = 0
let seen: string | null = null
let ended: string | null = null
let pause: Timer | null = null
let pauseBegan: number | null = null
let unsent: { id: string; lines: string } | null = null
let beat: Promise<unknown> = Promise.resolve()
let isReading = false
let writes: Promise<unknown> = Promise.resolve()
// Prompts a plugin sent, until the settings hook's event, which does not say so, has passed.
const fromPlugins = new Set<string>()

async function patch($: EngineInterface, change: Partial<View>) {
  const now = await read($, view)
  const next = { ...now, ...change }
  if (JSON.stringify(next) !== JSON.stringify(now)) {
    await update($, view, old => ({ ...old, ...change }))
  }
}

async function currentSession($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  if (id !== session) {
    // After /clear or a resume there is no session.start: this is how it shows.
    session = id
    title = null
    focused = null
    field = null
    await patch($, { docket: null, error: null, field: null, focused: null, session: id })
    await patch($, { isQuiet: Boolean(await $.store.get(quietKey(id))) })
    heartbeat($, id)
  }
  return id
}

function heartbeat($: EngineInterface, id: string) {
  if (id !== ended) beat = cli($, id, ['heartbeat', ...(title ? ['--title', title] : [])])
}

async function refresh($: EngineInterface): Promise<Docket | null> {
  const id = await currentSession($)
  const ran = await cli($, id, ['--json'])
  if (id !== session) return null
  let docket: Docket | null = null
  let error: string | null = null
  if (ran.isOk) {
    try {
      docket = parse(ran.stdout)
    } catch {
      error = 'docket gave an answer this pane cannot read.'
    }
  } else {
    error = ran.message
  }
  const before = (await read($, view)).docket?.items ?? []
  await patch($, docket ? { docket } : { error })
  if (docket) await keepFocus($, before, docket.items)
  return docket
}

/**
 * The terminal keeps its focus ring by place, not by key, so a list that changed
 * order would leave it on another item than the one a key then acts on.
 */
async function keepFocus($: EngineInterface, before: readonly Item[], after: readonly Item[]) {
  const order = (items: readonly Item[]) => items.map(item => item.id).join()
  if (!focused || order(before) === order(after)) return
  await $.clock.sleep(REDRAW_MS)
  if (field) return focus($, fieldKey(field))
  if (after.some(item => rowKey(item.id) === focused)) return focus($, focused)
  const at = before.findIndex(item => rowKey(item.id) === focused)
  const next = after[Math.min(at, after.length - 1)]
  if (next) await focus($, rowKey(next.id))
  else focused = null
}

async function tick($: EngineInterface) {
  if (isReading) return
  isReading = true
  try {
    ticks += 1
    const pane = (await $.ui.panes()).find(one => one.id === PANE)
    const isVisible = Boolean(pane?.isPlaced && pane.isShown)
    await patch($, { isPaneShown: isVisible })
    const id = await $.session.id()
    if (id === ended) return
    const now = await stamp($, id)
    if (now === seen && ticks % FULL_READ_EVERY !== 0) return
    const isChange = now !== seen && seen !== null && seen.startsWith(`${id} `)
    if (!(await refresh($))) return
    seen = now
    if (isChange) await tellSoon($, id)
  } finally {
    isReading = false
  }
}

async function expire($: EngineInterface, message: string) {
  if ((await read($, view)).error === message) await patch($, { error: null })
}

/**
 * Something changed. `docket inbox` knows what Claude has not heard and did not do
 * itself, and hands each change out once, so this and Docket's prompt hook never
 * tell the same thing twice.
 */
async function tellSoon($: EngineInterface, id: string) {
  const now = await $.clock.now()
  pauseBegan ??= now
  pause?.cancel()
  const wait = Math.max(0, Math.min(PAUSE_MS, pauseBegan + PAUSE_AT_MOST_MS - now))
  pause = $.clock.after(wait, () => void tell($, id))
}

async function tell($: EngineInterface, id: string) {
  pause = null
  pauseBegan = null
  if (id !== session || (await read($, view)).isQuiet) return
  const ran = await cli($, id, ['inbox'])
  // Each line names the docket for a reader without this message around it.
  const fresh = ran.isOk ? ran.stdout.trim().replace(/^Docket: /gm, '') : ''
  const lines = [unsent?.id === id ? unsent.lines : '', fresh].filter(Boolean).join('\n')
  if (!lines) return
  unsent = null
  try {
    // Idle, this starts a turn; mid-turn it goes in after the tool calls under way.
    await $.prompt.submit({ text: message(lines), wait: false })
  } catch {
    // The inbox will not say it again, so keep it for the next change.
    unsent = { id, lines }
  }
}

async function fail($: EngineInterface, message: string) {
  await patch($, { error: message })
  $.clock.after(ERROR_MS, () => {
void expire($, message)
  })
}

/** One change at a time, in the order they were asked for. */
function change($: EngineInterface, args: string[]): Promise<Ran> {
  const run = writes.then(async () => {
    const id = await currentSession($)
    const ran = await cli($, id, ['--as', 'me', ...args])
    if (ran.isOk) await patch($, { error: null })
    else await fail($, ran.message)
    await refresh($)
    return ran
  })
  writes = run.catch(() => undefined)
  return run
}

const focus = async ($: EngineInterface, key: string) => {
  // The `ui.focus` hook does not hear a move this mod makes itself.
  focused = key
  await patch($, { focused: key })
  await $.ui.focus({ requestId: PANE, key })
}

async function setField($: EngineInterface, next: Field | null, error: string | null = null) {
  field = next
  await patch($, { field: next, error })
  if (next) await focus($, fieldKey(next))
}

const addField = (): Field => ({ kind: 'add', n: ++fieldCount, text: '' })

async function closeField($: EngineInterface) {
  const was = field
  await setField($, null)
  const items = (await read($, view)).docket?.items ?? []
  const id = was && was.kind !== 'add' ? was.id : items.at(-1)?.id
  if (id) await focus($, rowKey(id))
}

/** The item leaves its place in the list, and the one after it gets the focus. */
async function leave($: EngineInterface, verb: 'done' | 'drop', item: Item) {
  const items = (await read($, view)).docket?.items ?? []
  const next = items[items.findIndex(one => one.id === item.id) + 1]
  const was = focused
  if (next && (verb === 'drop' || next.state !== 'done')) focused = rowKey(next.id)
  if (!(await change($, [verb, item.id])).isOk) focused = was
}

const toggle = async ($: EngineInterface, item: Item): Promise<void> => {
  if (item.state === 'done') await change($, ['reopen', item.id])
  else await leave($, 'done', item)
}

/** Enter or a click: answer a question that waits, tick anything else. */
const act = ($: EngineInterface, item: Item): Promise<void> =>
  isWaiting(item) ? answerField($, item) : toggle($, item)

/** A question's answer, or a comment on anything else: the command is the same. */
const answerField = ($: EngineInterface, item: Item): Promise<void> =>
  setField($, { kind: item.ask ? 'answer' : 'comment', id: item.id, n: ++fieldCount, text: item.answer ?? '' })

async function press($: EngineInterface, key: string) {
  if (key === 'a') return setField($, addField())
  if (key === 'u') return void (await change($, ['undo']))

  const items = (await read($, view)).docket?.items ?? []
  const at = items.findIndex(item => rowKey(item.id) === focused)
  if (key === 'up' || key === 'k' || key === 'down' || key === 'j') {
    const isUp = key === 'up' || key === 'k'
    const to = at < 0 ? (isUp ? items.length - 1 : 0) : at + (isUp ? -1 : 1)
    const target = items[Math.max(0, Math.min(items.length - 1, to))]
    if (target) await focus($, rowKey(target.id))
    return
  }

  const item = items[at]
  if (!item) return
  if (key === 'space') await toggle($, item)
  if (key === 's') await change($, [item.state === 'doing' ? 'reopen' : 'start', item.id])
  if (key === 'g') await change($, ['give', item.id, item.owner === 'me' ? '--claude' : '--me'])
  if (key === 'e') await setField($, { kind: 'edit', id: item.id, n: ++fieldCount, text: item.text })
  if (key === 'r') await answerField($, item)
  if (key === 'd') await leave($, 'drop', item)
}

async function submit($: EngineInterface, from: Field, value: string) {
  const text = value.trim()
  // Emptying an answer or comment that was there takes it back; any other empty field just closes.
  const isReply = from.kind === 'answer' || from.kind === 'comment'
  if (!text && !(isReply && from.text)) return closeField($)
  const ran = await change($, from.kind === 'add' ? addArgs(text) : [from.kind, from.id, '--', text])
  // Refused: the words stay in the field, to be shortened. Added: the field stays
  // open and empty, since the next item is often already in mind.
  if (!ran.isOk) await setField($, { ...from, n: ++fieldCount, text: value }, ran.message)
  else if (from.kind === 'add') await setField($, addField())
  else await closeField($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (!e.isInteractive) return next(e)
    await $.command.register({
      name: 'docket',
      description: "Open this conversation's docket",
      argumentHint: '[add <text>]',
      immediate: true,
    })
    // The pane comes back on its own only for a person who left it open.
    if (await $.store.get('isOpen')) void $.ui.open({ id: PANE, title: TITLE, columns: COLUMNS })
    // A reload can find a field drawn by the copy before it.
    await patch($, { field: null, error: null })
    $.clock.every(POLL_MS, () => void tick($))
    $.clock.every(HEARTBEAT_MS, () => {
      if (session) heartbeat($, session)
    })
    void tick($)
    return next(e)
  })

  on('prompt.submit', ($, e, next) => {
    if (e.origin.kind === 'plugin') fromPlugins.add(e.text.trim())
    return next(e)
  })

  // What the conversation is called: its own name once it has one, else how it began.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const isFromPlugin = fromPlugins.delete(e.prompt.trim()) || isUpdate(e.prompt)
    const isTyped = !isFromPlugin && (e.source === undefined || e.source === 'user')
    const known = title ?? (await read($, view)).docket?.title
    // An update that got in as a title does not count: the next typed prompt replaces it.
    const hasTitle = Boolean(known) && !isUpdate(known!)
    const first = isTyped && !hasTitle ? await $.session.redact(e.prompt.trim().split('\n')[0]!) : ''
    const named = e.session_title && !isUpdate(e.session_title) ? e.session_title : ''
    const wanted = (named || first).slice(0, TITLE_LENGTH)
    if (wanted && wanted !== title) {
      title = wanted
      if (session) heartbeat($, session)
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // `unload` is only this mod being turned off; the conversation goes on.
    if (e.reason === 'unload') return next(e)
    ended = e.sessionId
    session = null
    // A person can also resume the very conversation they are leaving.
    $.clock.after(3000, () => void (ended = null))
    await beat
    await cli($, e.sessionId, ['end'], 1200)
    return next(e)
  })

  on('command.run', { command: 'docket' }, async ($, e) => {
    const [verb = '', ...rest] = e.args.trim().split(/\s+/)
    const text = e.args.trim().slice(verb.length).trim()
    if (!verb) {
      await $.store.set('isOpen', true)
      await $.ui.open({ id: PANE, title: TITLE, focus: true, rows: 14, columns: COLUMNS })
      const first = (await refresh($))?.items[0]
      if (first) void focus($, rowKey(first.id))
      return {}
    }
    if (verb === 'quiet' && !text) {
      const id = await currentSession($)
      const isQuiet = !(await read($, view)).isQuiet
      if (isQuiet) await $.store.set(quietKey(id), true)
      else await $.store.delete(quietKey(id))
      await patch($, { isQuiet })
      if (!isQuiet) await tellSoon($, id)
      return {
        text: isQuiet
          ? 'Quiet: Claude hears of your changes with your next prompt.'
          : 'Claude is told of your changes as you make them.',
        isTextDisplayOnly: true,
      }
    }
    const args =
      verb === 'add' && text ? addArgs(text)
      : verb === 'goal' && text ? ['goal', '--', text]
      : verb === 'undo' && !text ? ['undo']
      : /^(done|start|reopen|drop)$/.test(verb) && rest.length === 1 ? [verb, rest[0]!]
      : /^(comment|answer)$/.test(verb) && rest.length > 1 ? [verb, rest[0]!, '--', text.slice(rest[0]!.length).trim()]
      : null
    if (!args) return { text: USAGE, isTextDisplayOnly: true }
    const ran = await change($, args)
    const { docket } = await read($, view)
    const after = summary(docket?.items ?? []) ?? 'nothing open'
    return { text: ran.isOk ? after : ran.message, isTextDisplayOnly: true }
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    if (e.origin.kind === 'person') await $.store.set('isOpen', false)
    field = null
    void patch($, { field: null, error: null })
    return next(e)
  })

  on('ui.focus', { requestId: PANE }, ($, e, next) => {
    focused = e.element ?? null
    void patch($, { focused })
    return next(e)
  })

  // Answered at once: the terminal waits 50 ms for a key, the work goes on after.
  on('ui.key', { component: 'Pane', requestId: PANE, key: KEYS }, ($, e, next) => {
    if (e.ctrl || e.meta) return next(e)
    if (field) {
      if (e.key !== 'escape') return next(e)
      void closeField($)
      return {}
    }
    if (e.key === 'escape') return next(e)
    void press($, e.key)
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const { docket, error, field: open, focused: key, isQuiet } = await read($, view)
    const items = docket?.items ?? []

    // Above the prompt every row counts, and the list scrolls between goal and keys.
    const isInline = e.props.placement === 'inline'
    const gap = isInline ? 0 : 1
    const hints = open ? FIELD_HINTS[open.kind] : hintsFor(items, key)

    const editor = (from: Field) => (
      <Box marginLeft={3} width={Math.max(12, e.props.bodyColumns - 3)}>
        <Input
          key={fieldKey(from)}
          value={from.text}
          placeholder={PLACEHOLDER[from.kind]}
          submitLabel={SUBMIT[from.kind]}
          onSubmit={text => void submit($, from, text)}
        />
      </Box>
    )

    const row = (item: Item) => {
      const isDone = item.state === 'done'
      return (
        <Button key={rowKey(item.id)} plain onPress={() => act($, item)}>
          <Box>
            <Box width={2} flexShrink={0}>
              <Text dimColor={isDone}>{MARK[item.state]}</Text>
            </Box>
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              <Text dimColor={isDone}>
                {item.ask && !isDone ? <Text color="warning">? </Text> : ''}
                {item.text} <Text dimColor>@{item.owner}</Text>
              </Text>
              {item.answer ? (
                <Box>
                  <Box width={2} flexShrink={0}>
                    <Text dimColor>→</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text dimColor>{item.answer}</Text>
                  </Box>
                </Box>
              ) : null}
            </Box>
          </Box>
        </Button>
      )
    }

    return (
      <Box flexDirection="column">
        {docket?.goal ? (
          <Box marginBottom={gap} paddingLeft={1}>
            <Text dimColor>{docket.goal}</Text>
          </Box>
        ) : null}
        <Box flexDirection="column" overflowY={isInline ? 'scroll' : undefined}>
          {items.map(item =>
            open?.kind === 'edit' && open.id === item.id ? (
              editor(open)
            ) : (open?.kind === 'answer' || open?.kind === 'comment') && open.id === item.id ? (
              <Box flexDirection="column">
                {row(item)}
                {editor(open)}
              </Box>
            ) : (
              row(item)
            ),
          )}
        </Box>
        {docket && items.length === 0 && !open ? (
          <Box paddingLeft={1}>
            <Text dimColor>Nothing on the docket.</Text>
          </Box>
        ) : null}
        {open?.kind === 'add' ? editor(open) : null}
        {error ? (
          <Box paddingLeft={1}>
            <Text color="error">{error}</Text>
          </Box>
        ) : null}
        {isQuiet ? (
          <Box paddingLeft={1}>
            <Text dimColor>quiet: Claude is told with your next prompt</Text>
          </Box>
        ) : null}
        {e.props.isFocused ? (
          <Box marginTop={gap} paddingLeft={1} flexWrap="wrap" columnGap={2}>
            {hints.map(hint => (
              <Text dimColor>{hint}</Text>
            ))}
          </Box>
        ) : null}
      </Box>
    )
  })

  // Pane closed: one dim line under the prompt, below the person's own status line.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const { docket, isPaneShown, isQuiet } = await read($, view)
    const text = isPaneShown || !docket ? undefined : summary(docket.items, isQuiet)
    if (!text) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Text dimColor>docket: {text}</Text>
      </Box>
    )
  })
}
