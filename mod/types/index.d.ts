export type Item = {
  id: string
  text: string
  state: 'open' | 'doing' | 'done'
  owner: 'me' | 'claude'
  ask: boolean
  answer: string | null
}

export type Docket = { title: string | null; goal: string | null; items: Item[] }

/** The one text field the pane can show: `n` tells one from the next, `text` is what it starts with. */
export type Field = { n: number; text: string } & ({ kind: 'add' } | { kind: 'edit' | 'answer' | 'comment'; id: string })

export type View = {
  session: string | null
  docket: Docket | null
  error: string | null
  field: Field | null
  /** The key of the element the keys act on. */
  focused: string | null
  /** Whether the pane is on screen; the count under the prompt shows when it is not. */
  isPaneShown: boolean
  /** Changes wait for the next prompt instead of being sent to Claude. */
  isQuiet: boolean
}

declare module 'claude-code' {
  interface PluginState {
    docket: { view: Shaped<View> }
  }
}
