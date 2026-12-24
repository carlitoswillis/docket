# Docket

A very short to-do list for each Claude Code conversation, shared by you and Claude. It
shows what is open and whose move it is. When the conversation ends, its docket becomes
history, which you can still read and edit. Dockets are Markdown files; a small CLI and
a one-page web panel write to them.

![The panel with invented conversations](docs/screenshots/desktop-light.png)

*All items shown here are invented.*

## Requirements

Node 20 or newer. No dependencies, no build step. Run it from a checkout:

```
git clone https://github.com/carlitoswillis/docket.git
cd docket
ln -s "$PWD/bin/docket" ~/.local/bin/docket     # any folder on your PATH
```

## CLI

Inside a conversation, `docket` works on that conversation's docket. Claude Code puts
the conversation's id in `CLAUDE_CODE_SESSION_ID`, so there is nothing to set up.

```
docket                                   this conversation's docket
docket add "<text>" [--me|--claude] [--ask]
docket start|done|reopen <id>
docket give <id> --me|--claude
docket answer <id> "<text>"              answer a question; "" takes it back
docket comment <id> "<text>"             the same, for a comment on any other item
docket edit <id> "<text>"
docket goal "<text>"
docket title "<text>"
docket drop <id>
docket undo                              reverse this docket's last change
docket history                           past conversations, newest first
docket show <conversation>               any docket, past or live
```

In a plain terminal, `docket` lists the live conversations and the most recent
history. To change a docket from there, or another conversation's docket, name it with
`--session`: its id, the start of its id, or its title.

```
docket done 3 --session Garden
```

`--ask` marks a question that is waiting on you. Answering it makes it Claude's move: the
item stays open, with your answer under it, until Claude has acted on it.

Every other item takes a comment, which changes neither its owner nor its state. An item has
one answer or comment at a time: a new one replaces it, the log keeps the old, and `undo`
brings it back. `--json` prints JSON. `--as <name>`
sets who the log says made the change; otherwise it is `me` in a terminal and `claude`
elsewhere.

Limits: 60 characters an item, 120 an answer or comment, 7 open items a docket. Finished items stay.

## History

A conversation is live from the moment something reports it, a hook or any `docket`
command run inside it, for as long as its Claude Code process runs. It becomes history
on `docket end`, or when that process is gone, so a crashed session ends up there too.
Where the process is not known, it is live for 90 seconds after the last report.
Resuming the conversation brings its docket back.

History is only a label. A past docket can be edited and undone like a live one, and
doing so does not make it live again.

## Hooks

With these in `~/.claude/settings.json`, every conversation is live from start to end,
and Claude hears about your changes with your next prompt:

```json
{
  "hooks": {
    "SessionStart": [
      { "matcher": "startup|resume|clear|fork",
        "hooks": [{ "type": "command", "command": "/path/to/docket/bin/docket", "args": ["heartbeat"], "async": true }] }
    ],
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "/path/to/docket/bin/docket", "args": ["inbox"], "timeout": 5 }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "/path/to/docket/bin/docket", "args": ["end"] }] }
    ]
  }
}
```

`docket inbox` prints what others changed on this docket since the last time, each item
once and in its final state, and nothing when there is no news:

```
Docket: answer to 3 "Raised beds or pots?": pots
Docket: comment on 1 "Measure the plot" by me: Use the long tape
Docket: 5 added by me: "Order seeds"
```

The other two print nothing. All three take the conversation from the JSON that hooks
get on stdin, or from the environment, and give up after a second rather than hold up
the conversation. They need `node` on the `PATH` that Claude Code was started with.

`docket heartbeat --title "<text>"` also names the docket. That name keeps following the
conversation until you set your own.

## The files

```
data/
  sessions/<id>.md      the docket
  sessions/<id>.json    folder, start, last seen, end, process
  logs/<id>.jsonl       every change, one a line
```

A docket is plain Markdown:

```
# Garden
goal: Ready for planting by the first warm week
- [ ] Raised beds or pots? @claude ? ^1
  answer: Raised beds by:me at:2026-03-15T09:30:00.000Z
- [~] Draft a planting calendar @claude ^3
- [x] Measure the plot @claude done:2026-03-14 ^2
  comment: Use the long tape by:me at:2026-03-15T09:31:00.000Z
```

`[~]` is in progress. `^1` is the item's id, `done:` the day it was finished. Hand
edits are fine: leave both off a new line and the next read fills them in. To answer a
question by hand, type `answer: <text>` on the line under it, and to comment on any other
item, `comment: <text>`. A line Docket cannot parse stays where it is and is reported.

Several processes can write at once; each write takes that docket's lock and replaces
the file in one step. Git ignores `data/`. Set `DOCKET_DIR` to use another folder.

### Coming from the one-list version

`node scripts/migrate-topics.mjs` turns each topic in the old `docket.md` into a past
docket with the topic's name, then moves the old files to `data/legacy/`. It is safe to
run twice.

## Claude Code pane

`mod/` is a Claude Code mod that shows the conversation's docket beside the chat: a
sidebar in a wide terminal, a framed block above the prompt in a narrow one.

```
claude --plugin-dir /path/to/docket/mod
```

`/docket` opens the pane and gives it the keyboard; Esc returns to the prompt.

```
 Ready for planting by the first warm week

┃○ ? Raised beds or pots? @me
 ◐ Draft a planting calendar @claude
 ✓ Measure the plot @claude

 enter answer  space done  s start  g give
 e edit  a add  d drop  u undo
```

Enter or a click ticks an item, or answers a question that is still waiting. A new item is
Claude's unless its text ends in `@me`. With the pane closed, one dim line under the prompt
gives the count. `/docket add <text>`, `goal`, `done`, `start`, `reopen`, `drop`, `comment <id> <text>`
and `undo` work without opening it. `r` on an item writes its answer or comment.

After a few seconds' pause, what you changed is sent to Claude as one message, which starts
a turn if Claude is idle and waits for the running tool call if not. `/docket quiet` turns
that off for the conversation; the prompt hook still tells Claude at your next prompt.

Tests: `claude plugin test mod`. The pane is drawn by Claude Code itself, so use the web
panel from a phone.

## Panel

```
node server/index.mjs                    # http://localhost:7770
pm2 start server/ecosystem.config.cjs    # or keep it running with pm2
```

Now has a slip for each live conversation. History lists the past ones, newest first,
a line each; tap one to open it in place and edit it like any other. The filter covers
both, so Mine shows everything waiting on you, however old the conversation.

A square is yours, a circle is Claude's, and `?` is a question for you. Tap a mark to
finish an item, its text for everything else, or a title to change the title or goal.
Type under a question to answer it: the move becomes Claude's, and the mark a circle.
Type under any other open item to leave a comment; nothing else about it changes.
The page updates as the files change. It checks its connection, and fetches everything
again when it reconnects or you come back to it, so a phone that slept shows what is true now.

<img src="docs/screenshots/phone-dark.png" width="300" alt="The panel on a phone, dark"> <img src="docs/screenshots/phone-sheet.png" width="300" alt="Editing one item on a phone">

`DOCKET_PORT` changes the port (default 7770). The panel listens on all interfaces but
answers only loopback, local network (LAN) and Tailscale tailnet clients. There is no
login, so anyone on those networks can read and change every docket. Set
`DOCKET_HOST=127.0.0.1` to keep it to one machine, and do not put it behind a public
proxy or tunnel.

## Tests

`npm test`
