import { expect, mock, test } from 'claude-code/testing'

import { addArgs, message, summary } from '../hooks/register'

const item = (id: number, text: string, more = {}) => ({
  id, text, state: 'open', owner: 'claude', ask: false, answer: null, ...more,
})

const PANE = {
  plugin: 'docket',
  component: 'Pane',
  requestId: 'docket',
  surface: 'terminal',
  props: {
    title: 'Docket',
    isFocused: true,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

/** Stands for the engine and the `docket` command; `calls` is what the mod ran. */
async function world($: any, on: any, items: ReturnType<typeof item>[], refuse?: string) {
  const calls: string[] = []
  const sent: any[] = []
  const inbox: string[] = []
  const clock = mock.clock(on)
  mock.store(on)
  mock.env(on, { HOME: '/home/me', PATH: '/bin' })
  const answers: Record<string, unknown> = {
    'command.register': { command: 'docket' },
    'ui.open': { isPlaced: true },
    'ui.panes': [{ id: 'docket', title: 'Docket', isShown: true, isFocused: true, isPlaced: true }],
    'session.id': 'abc',
  }
  for (const [name, value] of Object.entries(answers)) on(name, () => ({ value }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: calls.filter(call => call !== 'inbox').length, isLink: false, realPath: '/d/bin/docket' } }))
  on('process.run', (_: unknown, e: any) => {
    const args = e.argv.slice(e.argv.indexOf('--session') + 2).join(' ')
    const isRead = args === '--json'
    const news = args === 'inbox' ? (inbox.shift() ?? '') : ''
    if (!isRead) calls.push(args)
    const isRefused = refuse !== undefined && args.startsWith('--as')
    return {
      value: {
        exitCode: isRefused ? 1 : 0,
        stdout: isRead ? JSON.stringify({ session: { title: null }, goal: null, items }) : news,
        stderr: isRefused ? `${refuse}\n` : '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.end', (_: unknown, e: any) => ({ sessionId: e.sessionId }))
  on('prompt.submit', (_: unknown, e: any) => {
    sent.push(e)
    return { text: e.text }
  })
  on('session.redact', (_: unknown, e: any) => ({ value: e.text }))
  on('classic.UserPromptSubmit', () => ({}))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1100)
  return { calls, clock, sent, inbox }
}

test('the count under the prompt', () => {
  expect(summary([])).toBe(undefined)
  const items = [
    item(1, 'a', { owner: 'me' }),
    item(2, 'b?', { ask: true, answer: 'yes' }),
    item(3, 'c', { state: 'done' }),
  ] as any
  expect(summary(items)).toBe('2 open · 1 for you · 1 answered')
})

test('an added item can say whose it is', () => {
  expect(addArgs(' Book the venue @me ')).toEqual(['add', '--me', '--', 'Book the venue'])
  expect(addArgs('--dashes stay text')).toEqual(['add', '--', '--dashes stay text'])
})

test('a press ticks an item and opens the answer field on a waiting question', async ($, on) => {
  const { calls } = await world($, on, [
    item(1, 'Raised beds or pots?', { owner: 'me', ask: true }),
    item(2, 'Measure the plot'),
  ])
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'item:2' })
  expect(calls).toContain('--as me done 2')
  await ui.press({ key: 'item:1' })
  const field = await ui.find({ type: 'Input' })
  expect(field !== undefined).toBe(true)
  await ui.input({ key: field!.key!, text: 'pots' })
  expect(calls).toContain('--as me answer 1 -- pots')
  await ui.unmount()
})

test('a refusal is shown as the command words it', async ($, on) => {
  await world($, on, [item(1, 'Measure the plot')], 'This docket already has 7 open items.')
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'item:1' })
  expect(await ui.find({ type: 'Text', text: /already has 7 open/ })).toBeDefined()
  await ui.unmount()
})

test('an empty docket is one quiet line', async ($, on) => {
  await world($, on, [])
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /Nothing on the docket/ })).toBeDefined()
  await ui.unmount()
})

test('a conversation that ends closes its docket; turning the mod off does not', async ($, on) => {
  const { calls } = await world($, on, [])
  await $.session.end({ reason: 'unload', sessionId: 'abc', resume: {} } as any)
  expect(calls.includes('end')).toBe(false)
  await $.session.end({ reason: 'clear', sessionId: 'abc', resume: {} } as any)
  expect(calls).toContain('end')
})

test('a burst of changes reaches Claude as one message', async ($, on) => {
  const { calls, clock, sent, inbox } = await world($, on, [item(1, 'Measure the plot'), item(2, 'Buy soil')])
  const ui = await $.ui.mount(PANE)
  inbox.push('Docket: 1 "Measure the plot" by me: done\n')
  await ui.press({ key: 'item:1' })
  await clock.advance(3000)
  await ui.press({ key: 'item:2' })
  await clock.advance(3000)
  expect(sent).toHaveLength(0)
  await clock.advance(9000)
  expect(sent).toHaveLength(1)
  expect(sent[0].text).toMatch(/^Docket update from the owner:\n1 "Measure the plot" by me: done\n/)
  expect(calls.filter(call => call === 'inbox').length).toBe(1)
  await ui.unmount()
})

test('nothing new in the inbox, as after a change by Claude, sends nothing', async ($, on) => {
  const { calls, clock, sent } = await world($, on, [item(1, 'Measure the plot')])
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'item:1' })
  await clock.advance(12_000)
  expect(calls).toContain('inbox')
  expect(sent).toHaveLength(0)
  await ui.unmount()
})

test('quiet leaves the inbox for the next prompt', async ($, on) => {
  const { calls, clock } = await world($, on, [item(1, 'Measure the plot')])
  const ui = await $.ui.mount(PANE)
  await $.command.run({ command: 'docket', args: 'quiet' } as any)
  await ui.press({ key: 'item:1' })
  await clock.advance(12_000)
  expect(calls.includes('inbox')).toBe(false)
  await ui.unmount()
})

const submitted = ($: any, prompt: string, more = {}) =>
  $.classic.UserPromptSubmit({ prompt, ...more })
const titles = (calls: string[]) => calls.filter(call => call.startsWith('heartbeat --title'))

test('a docket update is not the first prompt; the next typed one is', async ($, on) => {
  const { calls } = await world($, on, [])
  await submitted($, message('1 "Buy soil" by me: done'))
  expect(titles(calls)).toEqual([])
  await submitted($, 'Plan the garden\nwith raised beds', { source: 'user' })
  expect(titles(calls)).toEqual(['heartbeat --title Plan the garden'])
})

test('a docket update is not taken from the session title either', async ($, on) => {
  const { calls } = await world($, on, [])
  const session_title = 'Docket update from the owner:'
  await submitted($, message('1 "Buy soil" by me: done'), { session_title })
  expect(titles(calls)).toEqual([])
  await submitted($, 'Plan the garden', { session_title })
  expect(titles(calls)).toEqual(['heartbeat --title Plan the garden'])
})

test('a prompt a plugin sent is not the first prompt, whatever it says', async ($, on) => {
  const { calls } = await world($, on, [])
  const origin = { kind: 'plugin', name: 'nightly' }
  await $.prompt.submit({ text: 'Run the nightly check', origin } as any)
  await submitted($, 'Run the nightly check')
  expect(titles(calls)).toEqual([])
  await submitted($, 'Plan the garden')
  expect(titles(calls)).toEqual(['heartbeat --title Plan the garden'])
})

test('a comment shows under its item', async ($, on) => {
  await world($, on, [item(1, 'Measure the plot', { answer: 'Long tape' })])
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /Long tape/ })).toBeDefined()
  await ui.unmount()
})

test('/docket comment writes a comment', async ($, on) => {
  const { calls } = await world($, on, [item(1, 'Measure the plot')])
  await $.command.run({ command: 'docket', args: 'comment 1 Use the long tape' } as any)
  expect(calls).toContain('--as me comment 1 -- Use the long tape')
})
