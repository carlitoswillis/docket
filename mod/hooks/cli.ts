import type { EngineInterface } from 'claude-code'

import type { Docket, Item } from '../types'

export type Ran = { isOk: true; stdout: string } | { isOk: false; message: string }

let command: string[] | null = null
let folder: string | null = null

// Claude Code started from an app or a login item can have a bare PATH, and the
// command is a Node script, so both it and node are looked for in the usual places.
async function locate($: EngineInterface): Promise<string[]> {
  if (command) return command
  const home = (await $.env.get('HOME')) ?? ''
  const path = (await $.env.get('PATH')) ?? ''
  const places = [`${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin']
  const search = [path, ...places].filter(Boolean).join(':')
  const candidates = [
    await $.env.get('DOCKET_BIN'),
    `${$.plugin.root}/../bin/docket`,
    ...places.map(place => `${place}/docket`),
  ]
  let found = 'docket'
  for (const candidate of candidates) {
    if (!candidate) continue
    const real = await $.fs.stat(candidate, { resolve: true }).then(
      stat => stat.realPath ?? candidate,
      () => null,
    )
    if (real) {
      found = candidate
      folder = (await $.env.get('DOCKET_DIR')) || real.replace(/\/bin\/[^/]+$/, '/data')
      break
    }
  }
  command = ['/usr/bin/env', `PATH=${search}`, found]
  return command
}

export async function docket(
  $: EngineInterface,
  session: string,
  args: string[],
  timeoutMs = 8000,
): Promise<Ran> {
  try {
    const head = await locate($)
    const ran = await $.process.run([...head, '--session', session, ...args], { timeoutMs })
    if (ran.exitCode === 0) return { isOk: true, stdout: ran.stdout }
    if (ran.exitCode === 127) command = null
    return { isOk: false, message: ran.stderr.trim() || `docket stopped with code ${ran.exitCode}.` }
  } catch {
    return { isOk: false, message: 'docket did not answer.' }
  }
}

/**
 * A cheap look at whether the list changed since last time, so that a quiet
 * second costs one stat and no process. It is only a hint: where the file is not
 * found the answer never changes, and the caller still reads now and then.
 */
export async function stamp($: EngineInterface, session: string): Promise<string> {
  await locate($)
  return $.fs.stat(`${folder}/sessions/${session}.md`).then(
    stat => `${session} ${stat.mtimeMs} ${stat.size}`,
    () => `${session} none`,
  )
}

/** Keeps only what the pane draws, so a heartbeat alone never causes a redraw. */
export function parse(stdout: string): Docket {
  const { session, goal, items } = JSON.parse(stdout) as {
    session?: { title?: string | null }
    goal?: string | null
    items?: (Omit<Item, 'id'> & { id: string | number })[]
  }
  return {
    title: session?.title || null,
    goal: goal || null,
    items: (items ?? []).map(({ id, text, state, owner, ask, answer }) => ({
      id: String(id),
      text,
      state,
      owner,
      ask: Boolean(ask),
      answer: answer || null,
    })),
  }
}
