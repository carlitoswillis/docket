// The Markdown side: parse one conversation's docket into lines and back.
//
//   # Garden
//   goal: Ready for planting by the first warm week
//   - [ ] Raised beds or pots? @claude ? ^3
//     answer: Raised beds by:me at:2026-03-15T09:30:00.000Z
//   - [x] Measure the plot @claude done:2026-03-14 ^4
//     comment: Use the long tape by:me at:2026-03-15T09:31:00.000Z
//
// Every line keeps its raw text, and only lines that change are rewritten, so
// anything written by hand (including lines we cannot parse) stays as it was.

const BOX = { open: ' ', doing: '~', done: 'x' };
const STATE = { ' ': 'open', '~': 'doing', x: 'done', X: 'done' };

const HEADING = /^#\s+(\S.*?)\s*$/;
const GOAL = /^goal:\s*(.*?)\s*$/i;
const ITEM = /^(\s*[-*]\s+)\[([ ~xX])\]\s+(\S.*?)\s*$/;
// Straight under its item: "answer:" under a question, "comment:" under any other.
// By hand, "<label>: <text>" is enough. Both are kept as the item's `answer`.
const REPLY = /^\s*(answer|comment):\s*(\S.*?)(?:\s+by:(\S+)\s+at:(\d{4}-\d\d-\d\dT[\d:.]+Z))?\s*$/i;
const NO_ANSWER = { answer: null, answeredAt: null, answeredBy: null };

export const isOpen = (item) => item.state !== 'done';
export const isAnswered = (item) => item.ask && item.answer !== null;

const labelOf = (item) => (item.ask ? 'answer' : 'comment');

// An answer or comment is part of its item's entry, so the two lines move and go together.
function itemLine(item, prefix = '- ') {
  const tail = [
    `@${item.owner}`,
    item.ask && '?',
    item.doneAt && `done:${item.doneAt}`,
    item.id && `^${item.id}`,
  ].filter(Boolean);
  const line = `${prefix}[${BOX[item.state]}] ${item.text} ${tail.join(' ')}`;
  if (item.answer === null) return line;
  return `${line}\n${' '.repeat(prefix.length)}${labelOf(item)}: ${item.answer} by:${item.answeredBy} at:${item.answeredAt}`;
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
  return { id, text, state: STATE[box], owner: owner ?? (ask ? 'me' : 'claude'), ask, doneAt, ...NO_ANSWER };
}

export function parse(source) {
  const doc = { lines: [], title: null, titleLine: null, goal: null, goalLine: null, items: [] };
  if (!source) return doc;
  let above = null;
  for (const raw of source.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/)) {
    const line = { kind: 'bad', raw };
    let m;
    const owed = above?.kind === 'item' && above.item.answer === null ? above : null;
    if (owed && (m = raw.match(REPLY)) && m[1].toLowerCase() === labelOf(owed.item)) {
      const [, , answer, answeredBy = null, answeredAt = null] = m;
      Object.assign(owed.item, { answer, answeredBy, answeredAt });
      if (!answeredAt && owed.item.ask) owed.item.owner = 'claude'; // new by hand: Claude's move
      owed.raw += `\n${raw}`;
      continue;
    }
    doc.lines.push(line);
    above = line;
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

// An "answer:" or "comment:" line that does not belong where it is stays as an
// unparsed line. It must not end up straight under an item that would take it.
const isStray = (line) => line?.kind === 'bad' && REPLY.test(line.raw);

export function insertItem(doc, fields, at = doc.items.length) {
  const item = { ...NO_ANSWER, ...fields };
  const line = { kind: 'item', prefix: '- ', item, raw: itemLine(item) };
  const next = doc.items[at];
  const after = doc.items.at(-1) ?? doc.goalLine ?? doc.titleLine;
  if (next) doc.lines.splice(doc.lines.indexOf(next), 0, line);
  else if (after) {
    let index = doc.lines.indexOf(after) + 1;
    while (isStray(doc.lines[index])) index++;
    doc.lines.splice(index, 0, line);
  } else doc.lines.push(line);
  doc.items.splice(at, 0, line);
}

export function removeItem(doc, line) {
  const index = doc.lines.indexOf(line);
  const gap = isStray(doc.lines[index + 1]) ? [{ kind: 'blank', raw: '' }] : [];
  doc.lines.splice(index, 1, ...gap);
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

// My decisions, mine, in progress, answered questions, Claude's, done.
function rank(item) {
  if (item.state === 'done') return 5;
  if (item.owner === 'me') return item.ask && !isAnswered(item) ? 0 : 1;
  if (item.state === 'doing') return 2;
  return isAnswered(item) ? 3 : 4;
}

function unparsed(doc) {
  let number = 1;
  return doc.lines.flatMap(({ kind, raw }) => {
    const line = number;
    number += raw.split('\n').length;
    return kind === 'bad' ? [{ line, text: raw }] : [];
  });
}

export const docView = (doc) => ({
  goal: doc.goal,
  items: doc.items.map((l) => ({ ...l.item })).sort((a, b) => rank(a) - rank(b)),
  unparsed: unparsed(doc),
});

const compact = (item) =>
  `${item.id} [${BOX[item.state]}] ${item.text} @${item.owner}${item.ask ? ' ?' : ''}` +
  (item.answer !== null ? `\n    ${labelOf(item)}: ${item.answer}` : '');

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
