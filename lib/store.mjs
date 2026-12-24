// The one way in and out of docket.md. Every write: lock, re-read, one change,
// temp file and rename, then a line in log.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withLock } from './lock.mjs';
import {
  addTopic, changeItem, docView, findItem, findTopic, insertItem, isOpen, itemLine,
  parse, removeItem, removeTopic, render, setGoalLine, topicView,
} from './format.mjs';

export { formatAll, formatTopic } from './format.mjs';

export const LIMITS = { text: 60, open: 7, topics: 7, goal: 120, topicName: 40 };

export class DocketError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DocketError';
    this.code = code;
  }
}

// `data/` beside this checkout, unless DOCKET_DIR says otherwise.
const DEFAULT_DIR = fileURLToPath(new URL('../data', import.meta.url));
export const dataDir = () => process.env.DOCKET_DIR || DEFAULT_DIR;

export function paths() {
  const dir = dataDir();
  return {
    docket: path.join(dir, 'docket.md'),
    archive: path.join(dir, 'archive.md'),
    log: path.join(dir, 'log.jsonl'),
  };
}

// --- time ---------------------------------------------------------------

let clock = () => new Date();
/** For tests: replace the clock; call with nothing to restore it. */
export const setClock = (fn = () => new Date()) => { clock = fn; };

function today() {
  const d = clock();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Done items stay through the end of the next local day.
function isExpired(item) {
  if (item.state !== 'done' || !item.doneAt) return false;
  const [y, m, d] = item.doneAt.split('-').map(Number);
  return clock() >= new Date(y, m - 1, d + 2);
}

// --- files --------------------------------------------------------------

const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
};

function writeAtomic(file, text) {
  const temp = path.join(path.dirname(file), `.docket.${process.pid}.tmp`);
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

const readLog = () => readText(paths().log).split('\n').flatMap((line) => {
  try { return line ? [JSON.parse(line)] : []; } catch { return []; }
});

// --- one locked write ---------------------------------------------------

function transaction(work) {
  const files = paths();
  fs.mkdirSync(dataDir(), { recursive: true });
  return withLock(path.join(dataDir(), '.lock'), (checkLock) => {
    const source = readText(files.docket);
    const tx = { doc: parse(source), log: [], archive: [] };
    tidy(tx);
    let refusal, result;
    try { result = work(tx); } catch (e) {
      // `work` refuses before it changes anything, so tidying can still be saved.
      if (!(e instanceof DocketError)) throw e;
      refusal = e;
    }
    checkLock();
    const text = render(tx.doc);
    // Archive first: a crash in between leaves an item in both places, never in neither.
    if (tx.archive.length) fs.appendFileSync(files.archive, archiveText(files.archive, tx.archive));
    if (text !== source && tx.log.length + tx.archive.length + (tx.touched ? 1 : 0)) writeAtomic(files.docket, text);
    if (tx.log.length) fs.appendFileSync(files.log, tx.log.map((e) => JSON.stringify(e) + '\n').join(''));
    if (refusal) throw refusal;
    return result;
  });
}

function record(tx, action, actor, topic, before, after, extra = {}) {
  const entry = {
    time: clock().toISOString(), actor: actor || 'unknown', action, topic,
    before, after, ...extra, key: randomUUID().slice(0, 8),
  };
  tx.log.push(entry);
  return entry;
}

function archiveText(file, lines) {
  const heading = `## ${today()}`;
  const old = readText(file);
  const last = old.match(/^## .*$/gm)?.at(-1);
  const start = last === heading ? '' : `${old ? '\n' : ''}${heading}\n`;
  return start + lines.join('\n') + '\n';
}

const archiveItem = (tx, topic, item, note) =>
  tx.archive.push(`${itemLine(item)} (${topic.name}${note ? `, ${note}` : ''})`);

// --- upkeep: hand edits and the archive rule ------------------------------

function needsTidy(doc) {
  const seen = new Set();
  return doc.topics.some((t) => t.items.some(({ item }) => {
    const odd = !item.id || seen.has(item.id) || (item.state === 'done') !== Boolean(item.doneAt) || isExpired(item);
    seen.add(item.id);
    return odd;
  }));
}

function tidy(tx) {
  if (!needsTidy(tx.doc)) return;
  const seen = new Set();
  for (const topic of tx.doc.topics) {
    for (const line of [...topic.items]) {
      const { item } = line;
      const before = { ...item };
      const isNew = !item.id || seen.has(item.id);
      if (isNew) changeItem(line, { id: nextId(tx, topic.name) });
      seen.add(item.id);
      if (item.state === 'done' && !item.doneAt) changeItem(line, { doneAt: today() });
      if (item.state !== 'done' && item.doneAt) {
        changeItem(line, { doneAt: null });
        tx.touched = true;
      }
      if (isNew || (item.doneAt && !before.doneAt)) {
        record(tx, 'adopt', 'hand', topic.name, isNew ? null : before, { ...item });
      }
      if (isExpired(item)) {
        archiveItem(tx, topic, item);
        removeItem(tx.doc, topic, line);
        record(tx, 'archive', 'docket', topic.name, { ...item }, null);
      }
    }
  }
}

// Ids are the topic's initial plus a counter shared by every topic with that
// initial. The next number is one past any ever seen in the list, the archive or
// the log, so an id is never reused and there is no counter file to lose.
function nextId(tx, topicName) {
  const letter = topicName.normalize('NFD').toLowerCase().match(/[a-z]/)?.[0] ?? 'x';
  if (!tx.top) {
    tx.top = new Map();
    const note = (id) => tx.top.set(id[0], Math.max(tx.top.get(id[0]) ?? 0, Number(id.slice(1))));
    const { archive, log } = paths();
    for (const t of tx.doc.topics) for (const l of t.items) if (l.item.id) note(l.item.id);
    for (const m of readText(archive).matchAll(/ \^([a-z]\d{1,6})\b/g)) note(m[1]);
    for (const m of readText(log).matchAll(/"id":"([a-z]\d{1,6})"/g)) note(m[1]);
  }
  const n = (tx.top.get(letter) ?? 0) + 1;
  tx.top.set(letter, n);
  return `${letter}${n}`;
}

// --- checks -------------------------------------------------------------

const clean = (value) => String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();

function cleanText(value) {
  const text = clean(value).replace(/ \?$/, '?');
  if (!text || text === '?') throw new DocketError('bad_input', 'An item needs some text.');
  checkLength(text, LIMITS.text, 'Item text');
  return text;
}

function checkLength(text, limit, what) {
  const length = [...text].length;
  if (length > limit) {
    throw new DocketError('too_long', `${what} is ${length} characters; the limit is ${limit}. Shorten it by ${length - limit}.`);
  }
}

function checkOwner(owner) {
  if (owner !== 'me' && owner !== 'claude') throw new DocketError('bad_input', 'Owner must be "me" or "claude".');
}

function mustFind(doc, id) {
  const key = clean(id).replace(/^\^/, '').toLowerCase();
  const found = findItem(doc, key);
  if (!found) throw new DocketError('not_found', `No item "${clean(id)}" on the docket.`);
  return found;
}

function checkRoom(topic) {
  const open = topic.items.map((l) => l.item).filter(isOpen);
  if (open.length < LIMITS.open) return;
  const pick = open.find((i) => i.state === 'doing') ?? open[0];
  throw new DocketError('topic_full',
    `${topic.name} already has ${open.length} open items; the limit is ${LIMITS.open}. ` +
    `Finish or drop one first, for example ${pick.id} "${pick.text}".`);
}

// A topic whose items have all been archived gives up its place when it is needed.
function makeTopicRoom(tx, actor) {
  const { topics } = tx.doc;
  if (topics.length < LIMITS.topics) return;
  const empty = topics.find((t) => !t.items.length && !t.bad);
  if (empty && topics.length === LIMITS.topics) {
    tx.archive.push(`# ${empty.name}${empty.goal ? ` (goal: ${empty.goal})` : ''}`);
    removeTopic(tx.doc, empty);
    record(tx, 'retire', actor, empty.name, { goal: empty.goal }, null);
    return;
  }
  const openIn = (t) => t.items.filter((l) => isOpen(l.item)).length;
  const pick = [...topics].sort((a, b) => openIn(a) - openIn(b))[0];
  const n = openIn(pick);
  throw new DocketError('too_many_topics',
    `There are already ${topics.length} topics; the limit is ${LIMITS.topics}. Clear one first, for example ` +
    `${pick.name} (${n} open): finish or drop what is left in it` +
    `${pick.items.length ? ` (${pick.items.map((l) => l.item.id).join(', ')})` : ''}.`);
}

// --- public API -----------------------------------------------------------

export async function read() {
  const doc = parse(readText(paths().docket));
  return needsTidy(doc) ? transaction((tx) => docView(tx.doc)) : docView(doc);
}

export async function add(topicName, text, { owner, ask = false, actor } = {}) {
  const name = clean(topicName);
  if (!name) throw new DocketError('bad_input', 'A topic needs a name.');
  checkLength(name, LIMITS.topicName, 'Topic name');
  text = cleanText(text);
  if (owner !== undefined) checkOwner(owner);
  // A decision is by definition waiting on the owner.
  owner = ask ? 'me' : owner ?? 'claude';
  return transaction((tx) => {
    let topic = findTopic(tx.doc, name);
    const newTopic = !topic;
    if (topic) checkRoom(topic);
    else {
      makeTopicRoom(tx, actor);
      topic = addTopic(tx.doc, name);
    }
    const item = { id: nextId(tx, topic.name), text, state: 'open', owner, ask: Boolean(ask), doneAt: null };
    insertItem(tx.doc, topic, item);
    const change = record(tx, 'add', actor, topic.name, null, { ...item }, newTopic ? { newTopic } : {});
    return { topic: topicView(topic), change };
  });
}

function changeOne(id, action, actor, fieldsFor) {
  return transaction((tx) => {
    const { topic, line } = mustFind(tx.doc, id);
    const before = { ...line.item };
    const fields = fieldsFor(line.item, topic);
    const same = Object.entries(fields).every(([k, v]) => before[k] === v);
    if (same) {
      // Nothing to do, so nothing to log or undo.
      const change = { time: clock().toISOString(), actor, action, topic: topic.name, before, after: before, noop: true };
      return { topic: topicView(topic), change };
    }
    changeItem(line, fields);
    const change = record(tx, action, actor, topic.name, before, { ...line.item });
    return { topic: topicView(topic), change };
  });
}

const ACTION = { open: 'reopen', doing: 'start', done: 'done' };

export async function setState(id, state, { actor } = {}) {
  if (!Object.hasOwn(ACTION, state)) throw new DocketError('bad_input', 'State must be "open", "doing" or "done".');
  return changeOne(id, ACTION[state], actor, (item, topic) => {
    if (state === 'done') return { state, doneAt: item.doneAt ?? today() };
    if (item.state === 'done') checkRoom(topic);
    return { state, doneAt: null };
  });
}

export async function give(id, owner, { actor } = {}) {
  checkOwner(owner);
  // Handing a question to Claude means it has been answered.
  return changeOne(id, 'give', actor, (item) => ({ owner, ask: owner === 'me' && item.ask }));
}

export async function edit(id, text, { actor } = {}) {
  text = cleanText(text);
  return changeOne(id, 'edit', actor, () => ({ text }));
}

export async function setGoal(topicName, text, { actor } = {}) {
  const goal = clean(text) || null;
  if (goal) checkLength(goal, LIMITS.goal, 'Goal');
  return transaction((tx) => {
    const topic = findTopic(tx.doc, clean(topicName));
    if (!topic) throw new DocketError('not_found', `No topic "${clean(topicName)}". Add an item to it first.`);
    const before = { goal: topic.goal };
    if (goal === topic.goal) {
      const change = { time: clock().toISOString(), actor, action: 'goal', topic: topic.name, before, after: before, noop: true };
      return { topic: topicView(topic), change };
    }
    setGoalLine(tx.doc, topic, goal);
    const change = record(tx, 'goal', actor, topic.name, before, { goal });
    return { topic: topicView(topic), change };
  });
}

export async function drop(id, { actor } = {}) {
  return transaction((tx) => {
    const { topic, line } = mustFind(tx.doc, id);
    const at = topic.items.indexOf(line);
    archiveItem(tx, topic, line.item, 'dropped');
    removeItem(tx.doc, topic, line);
    const change = record(tx, 'drop', actor, topic.name, { ...line.item }, null, { at });
    return { topic: topicView(topic), change };
  });
}

// What each action changed, so undo puts back only that and leaves later hand
// edits to the rest of the line alone.
const FIELDS = {
  start: ['state', 'doneAt'], done: ['state', 'doneAt'], reopen: ['state', 'doneAt'],
  give: ['owner', 'ask'], edit: ['text'],
};
const UNDOABLE = new Set(['add', 'drop', 'goal', ...Object.keys(FIELDS)]);

export async function undo({ actor } = {}) {
  return transaction((tx) => {
    const log = readLog();
    const undone = new Set(log.map((e) => e.undoes).filter(Boolean));
    const entry = log.findLast((e) => UNDOABLE.has(e.action) && !undone.has(e.key));
    if (!entry) throw new DocketError('nothing_to_undo', 'Nothing to undo.');

    const id = (entry.before ?? entry.after)?.id;
    const found = id ? findItem(tx.doc, id) : null;
    let topic = found?.topic ?? findTopic(tx.doc, entry.topic);
    let before = null, after = null;

    if (entry.action === 'add') {
      if (found) {
        before = { ...found.line.item };
        archiveItem(tx, topic, before, 'add undone');
        removeItem(tx.doc, topic, found.line);
      }
      if (topic && entry.newTopic && !topic.items.length && !topic.bad && !topic.goal) removeTopic(tx.doc, topic);
    } else {
      topic ??= addTopic(tx.doc, entry.topic);
      if (entry.action === 'goal') {
        before = { goal: topic.goal };
        after = entry.before;
        setGoalLine(tx.doc, topic, after.goal);
      } else if (found) {
        before = { ...found.line.item };
        const fields = FIELDS[entry.action] ?? Object.keys(entry.before);
        changeItem(found.line, Object.fromEntries(fields.map((k) => [k, entry.before[k]])));
        after = { ...found.line.item };
      } else {
        // Dropped, or archived since: bring it back as it was.
        after = { ...entry.before };
        insertItem(tx.doc, topic, { ...after }, entry.at);
      }
    }
    const change = record(tx, 'undo', actor, topic?.name ?? entry.topic, before, after, {
      undoes: entry.key, undid: { action: entry.action, actor: entry.actor },
    });
    return { topic: topic ? topicView(topic) : { name: entry.topic, goal: null, items: [] }, change };
  });
}
