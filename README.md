# Docket

One very short to-do list, shared by you and your Claude Code sessions. It shows what
is open and whose move it is. The list is a Markdown file; a small CLI and a one-page
web panel write to it.

![The panel with invented topics](docs/screenshots/desktop-light.png)

*All items shown here are invented.*

## Requirements

Node 20 or newer. No dependencies, no build step. Run it from a checkout:

```
git clone https://github.com/carlitoswillis/docket.git
cd docket
ln -s "$PWD/bin/docket" ~/.local/bin/docket     # any folder on your PATH
```

## CLI

```
docket                                   everything open
docket <topic>                           one topic, with recently finished items
docket add <topic> "<text>" [--me|--claude] [--ask]
docket start|done|reopen <id>
docket give <id> --me|--claude
docket edit <id> "<text>"
docket goal <topic> "<text>"
docket drop <id>                         archive without doing
docket undo                              reverse the last change, whoever made it
```

`--ask` marks a question that is waiting on you. `--json` prints JSON. `--as <name>`
sets who the log says made the change; otherwise it is `me` in a terminal and `claude`
elsewhere.

Limits: 60 characters an item, 7 open items a topic, 7 topics.

## The file

```
# Garden
goal: Ready for planting by the first warm week
- [ ] Raised beds or pots? @me ? ^g3
- [~] Draft a planting calendar @claude ^g5
- [x] Measure the plot @claude done:2026-03-14 ^g4

# Kitchen
- [ ] Find the brass wall anchors @claude ^k1

# Trip
goal: Three days, one bag each
- [ ] Book the train @me ^t1
```

`[~]` is in progress. `^g3` is the item's id, `done:` the day it was finished. Hand
edits are fine: leave both off a new line and the next read fills them in. A line
Docket cannot parse stays where it is and is reported.

Finished items move to `archive.md` after the end of the next day. Dropped items go
there at once. Every change is a line in `log.jsonl`. Several sessions can write at
once; each write takes a lock and replaces the file in one step.

All three files live in `data/`, which git ignores. Set `DOCKET_DIR` to use another
folder.

## Panel

```
node server/index.mjs                    # http://localhost:7770
pm2 start server/ecosystem.config.cjs    # or keep it running with pm2
```

It updates as the file changes. A square is yours, a circle is Claude's, and `?` is a
question for you. Tap a mark to finish an item, or its text for everything else.

<img src="docs/screenshots/phone-dark.png" width="300" alt="The panel on a phone, dark"> <img src="docs/screenshots/phone-sheet.png" width="300" alt="Editing one item on a phone">

`DOCKET_PORT` changes the port (default 7770). The panel listens on all interfaces but
answers only loopback, local network (LAN) and Tailscale tailnet clients. There is no
login, so anyone on those networks can read and change the list. Set
`DOCKET_HOST=127.0.0.1` to keep it to one machine, and do not put it behind a public
proxy or tunnel.

## Tests

`npm test`
