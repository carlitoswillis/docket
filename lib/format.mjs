// The Markdown side: parse docket.md into lines, and turn items back into lines.
//
//   - [ ] Raised beds or pots? @me ? ^g3
//   - [x] Measure the plot @claude done:2026-03-14 ^g4
//
// Every line keeps its raw text, and only lines that change are rewritten, so
// anything written by hand (including lines we cannot parse) stays as it was.

const BOX = { open: ' ', doing: '~', done: 'x' };
const STATE = { ' ': 'open', '~': 'doing', x: 'done', X: 'done' };

const HEADING = /^#\s+(\S.*?)\s*$/;
const GOAL = /^goal:\s*(.*?)\s*$/i;
const ITEM = /^(\s*[-*]\s+)\[([ ~xX])\]\s+(\S.*?)\s*$/;

export const isOpen = (item) => item.state !== 'done';

export function itemLine(item, prefix = '- ') {
  const tail = [
    `@${item.owner}`,
    item.ask && '?',
    item.doneAt && `done:${item.doneAt}`,
    item.id && `^${item.id}`,
  ].filter(Boolean);
  return `${prefix}[${BOX[item.state]}] ${item.text} ${tail.join(' ')}`;
}

// Trailing tokens are read from the end and may come in any order. The owner is
// always the leftmost one we write, so text that itself ends in "@me" or "^a1"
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
    if (!id && (got = take(/(?:^|\s+)\^([a-z]\d{1,6})$/))) id = got;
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
  const doc = { lines: [], topics: [] };
  let topic = null;
  for (const raw of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = { kind: 'bad', raw };
    doc.lines.push(line);
    let m;
    if (!raw.trim()) {
      line.kind = 'blank';
    } else if ((m = raw.match(HEADING))) {
      line.kind = 'heading';
      topic = findTopic(doc, m[1]);
      if (!topic) doc.topics.push((topic = { name: m[1], head: line, goal: null, goalLine: null, items: [], bad: 0 }));
    } else if (topic && !topic.goalLine && (m = raw.match(GOAL))) {
      line.kind = 'goal';
      topic.goal = m[1] || null;
      topic.goalLine = line;
    } else {
      m = topic && raw.match(ITEM);
      const item = m && parseItem(m[2], m[3]);
      if (item) {
        Object.assign(line, { kind: 'item', item, prefix: m[1] });
        topic.items.push(line);
      } else if (topic) topic.bad++;
    }
  }
  return doc;
}

export const render = (doc) => doc.lines.map((l) => l.raw).join('\n').replace(/\n*$/, '\n');

export const findTopic = (doc, name) =>
  doc.topics.find((t) => t.name.toLowerCase() === name.toLowerCase());

export function findItem(doc, id) {
  for (const topic of doc.topics) {
    const line = topic.items.find((l) => l.item.id === id);
    if (line) return { topic, line };
  }
  return null;
}

export function changeItem(line, fields) {
  Object.assign(line.item, fields);
  line.raw = itemLine(line.item, line.prefix);
}

export function insertItem(doc, topic, item, at = topic.items.length) {
  const line = { kind: 'item', prefix: '- ', item, raw: itemLine(item) };
  const next = topic.items[at];
  if (next) doc.lines.splice(doc.lines.indexOf(next), 0, line);
  else {
    const after = topic.items.at(-1) ?? topic.goalLine ?? topic.head;
    doc.lines.splice(doc.lines.indexOf(after) + 1, 0, line);
  }
  topic.items.splice(at, 0, line);
  return line;
}

export function removeItem(doc, topic, line) {
  doc.lines.splice(doc.lines.indexOf(line), 1);
  topic.items.splice(topic.items.indexOf(line), 1);
}

export function addTopic(doc, name) {
  while (doc.lines.length && doc.lines.at(-1).kind === 'blank') doc.lines.pop();
  if (doc.lines.length) doc.lines.push({ kind: 'blank', raw: '' });
  const head = { kind: 'heading', raw: `# ${name}` };
  doc.lines.push(head);
  const topic = { name, head, goal: null, goalLine: null, items: [], bad: 0 };
  doc.topics.push(topic);
  return topic;
}

// Only for topics with no items and no unparsed lines.
export function removeTopic(doc, topic) {
  const same = (l) => l.kind === 'heading' && l.raw.match(HEADING)[1].toLowerCase() === topic.name.toLowerCase();
  doc.lines = doc.lines.filter((l) => l !== topic.goalLine && !same(l));
  doc.topics.splice(doc.topics.indexOf(topic), 1);
}

export function setGoalLine(doc, topic, goal) {
  if (!goal) {
    if (topic.goalLine) doc.lines.splice(doc.lines.indexOf(topic.goalLine), 1);
    topic.goalLine = null;
  } else if (topic.goalLine) {
    topic.goalLine.raw = `goal: ${goal}`;
  } else {
    topic.goalLine = { kind: 'goal', raw: `goal: ${goal}` };
    doc.lines.splice(doc.lines.indexOf(topic.head) + 1, 0, topic.goalLine);
  }
  topic.goal = goal || null;
}

// Owner's decisions, owner's items, in progress, Claude's, done.
function rank(item) {
  if (item.state === 'done') return 4;
  if (item.owner === 'me') return item.ask ? 0 : 1;
  return item.state === 'doing' ? 2 : 3;
}

export const topicView = (topic) => ({
  name: topic.name,
  goal: topic.goal,
  items: topic.items.map((l) => ({ ...l.item })).sort((a, b) => rank(a) - rank(b)),
});

export const docView = (doc) => ({
  topics: doc.topics.map(topicView),
  unparsed: doc.lines.flatMap((l, i) => (l.kind === 'bad' ? [{ line: i + 1, text: l.raw }] : [])),
});

const compact = (item) =>
  `${item.id} [${BOX[item.state]}] ${item.text} @${item.owner}${item.ask ? ' ?' : ''}`;

const head = (topic) => [`# ${topic.name}`, ...(topic.goal ? [`goal: ${topic.goal}`] : [])];

export const formatTopic = (topic) =>
  [...head(topic), ...(topic.items.length ? topic.items.map(compact) : ['(nothing here)'])].join('\n');

// The overview shows what is open; finished items are only counted.
export function formatAll(state) {
  if (!state.topics.length) return 'Nothing on the docket.';
  return state.topics.map((topic) => {
    const done = topic.items.filter((i) => !isOpen(i)).length;
    return [
      ...head(topic),
      ...topic.items.filter(isOpen).map(compact),
      ...(done ? [`(${done} done)`] : topic.items.length ? [] : ['(nothing here)']),
    ].join('\n');
  }).join('\n\n');
}
