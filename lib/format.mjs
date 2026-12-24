// The Markdown side: parse one conversation's docket into lines and back.
//
//   # Garden
//   goal: Ready for planting by the first warm week
//   - [ ] Raised beds or pots? @me ? ^3
//   - [x] Measure the plot @claude done:2026-03-14 ^4
//
// Every line keeps its raw text, and only lines that change are rewritten, so
// anything written by hand (including lines we cannot parse) stays as it was.

const BOX = { open: ' ', doing: '~', done: 'x' };
const STATE = { ' ': 'open', '~': 'doing', x: 'done', X: 'done' };

const HEADING = /^#\s+(\S.*?)\s*$/;
const GOAL = /^goal:\s*(.*?)\s*$/i;
const ITEM = /^(\s*[-*]\s+)\[([ ~xX])\]\s+(\S.*?)\s*$/;

export const isOpen = (item) => item.state !== 'done';

function itemLine(item, prefix = '- ') {
  const tail = [
    `@${item.owner}`,
    item.ask && '?',
    item.doneAt && `done:${item.doneAt}`,
    item.id && `^${item.id}`,
  ].filter(Boolean);
  return `${prefix}[${BOX[item.state]}] ${item.text} ${tail.join(' ')}`;
}

// Trailing tokens are read from the end and may come in any order. The owner is
// always the leftmost one we write, so text that itself ends in "@me" or "^1"
// is not mistaken for a token.
function parseItem(box, rest) {
  let text = rest;
  let id = null, doneAt = null, owner = null, ask = false;
  const take = (re) => {
    const m = text.match(re);
    if (m) text = text.slice(0, m.index);
    return m?.[1];
  };
  for (;;) {
    let got;
    if (!id && (got = take(/(?:^|\s+)\^([1-9]\d{0,5})$/))) id = Number(got);
    else if (!doneAt && (got = take(/(?:^|\s+)done:(\d{4}-\d\d-\d\d)$/))) doneAt = got;
    else if (!ask && take(/(?:^|\s+)(\?)$/)) ask = true;
    else break;
  }
  owner = take(/(?:^|\s+)@(me|claude)$/) ?? null;
  if (owner && !ask && take(/\s+(\?)$/)) ask = true;
  if (!text) return null;
  // A new hand-written question counts as a decision unless it is Claude's.
  if (!id && text.endsWith('?') && owner !== 'claude') ask = true;
  return { id, text, state: STATE[box], owner: owner ?? (ask ? 'me' : 'claude'), ask, doneAt };
}

export function parse(source) {
  const doc = { lines: [], title: null, titleLine: null, goal: null, goalLine: null, items: [] };
  if (!source) return doc;
  for (const raw of source.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/)) {
    const line = { kind: 'bad', raw };
    doc.lines.push(line);
    let m;
    if (!raw.trim()) {
      line.kind = 'blank';
    } else if (!doc.titleLine && (m = raw.match(HEADING))) {
      line.kind = 'title';
      doc.title = m[1];
      doc.titleLine = line;
    } else if (!doc.goalLine && (m = raw.match(GOAL))) {
      line.kind = 'goal';
      doc.goal = m[1] || null;
      doc.goalLine = line;
    } else {
      m = raw.match(ITEM);
      const item = m && parseItem(m[2], m[3]);
      if (item) {
        Object.assign(line, { kind: 'item', item, prefix: m[1] });
        doc.items.push(line);
      }
    }
  }
  return doc;
}

export const render = (doc) => (doc.lines.length ? doc.lines.map((l) => l.raw).join('\n') + '\n' : '');

export const findItem = (doc, id) => doc.items.find((l) => l.item.id === id);

export function changeItem(line, fields) {
  Object.assign(line.item, fields);
  line.raw = itemLine(line.item, line.prefix);
}

export function insertItem(doc, item, at = doc.items.length) {
  const line = { kind: 'item', prefix: '- ', item, raw: itemLine(item) };
  const next = doc.items[at];
  const after = doc.items.at(-1) ?? doc.goalLine ?? doc.titleLine;
  if (next) doc.lines.splice(doc.lines.indexOf(next), 0, line);
  else if (after) doc.lines.splice(doc.lines.indexOf(after) + 1, 0, line);
  else doc.lines.push(line);
  doc.items.splice(at, 0, line);
}

export function removeItem(doc, line) {
  doc.lines.splice(doc.lines.indexOf(line), 1);
  doc.items.splice(doc.items.indexOf(line), 1);
}

function setHeadLine(doc, key, value, raw, at) {
  const line = doc[`${key}Line`];
  if (!value) {
    if (line) doc.lines.splice(doc.lines.indexOf(line), 1);
    doc[`${key}Line`] = null;
  } else if (line) {
    line.raw = raw;
  } else {
    doc.lines.splice(at, 0, (doc[`${key}Line`] = { kind: key, raw }));
  }
  doc[key] = value || null;
}

export const setTitleLine = (doc, title) => setHeadLine(doc, 'title', title, `# ${title}`, 0);
export const setGoalLine = (doc, goal) =>
  setHeadLine(doc, 'goal', goal, `goal: ${goal}`, doc.lines.indexOf(doc.titleLine) + 1);

// My decisions, mine, in progress, Claude's, done.
function rank(item) {
  if (item.state === 'done') return 4;
  if (item.owner === 'me') return item.ask ? 0 : 1;
  return item.state === 'doing' ? 2 : 3;
}

export const docView = (doc) => ({
  goal: doc.goal,
  items: doc.items.map((l) => ({ ...l.item })).sort((a, b) => rank(a) - rank(b)),
  unparsed: doc.lines.flatMap((l, i) => (l.kind === 'bad' ? [{ line: i + 1, text: l.raw }] : [])),
});

const compact = (item) =>
  `${item.id} [${BOX[item.state]}] ${item.text} @${item.owner}${item.ask ? ' ?' : ''}`;

/** What to call a conversation that may have no title. */
export const nameOf = ({ title, id }) => title ?? `Untitled (${id.slice(0, 8)})`;

export function formatDocket({ session, goal, items }) {
  const past = !session.live && (session.endedAt ?? session.lastSeenAt);
  return [
    `# ${nameOf(session)}${past ? ' (history)' : ''}`,
    ...(goal ? [`goal: ${goal}`] : []),
    ...(items.length ? items.map(compact) : ['(nothing here)']),
  ].join('\n');
}
