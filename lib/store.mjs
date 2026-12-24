// One docket per Claude Code conversation. The one way in and out of the data:
//
//   sessions/<id>.md     the docket: title, goal, items. Fine to edit by hand.
//   sessions/<id>.json   when and where: cwd, startedAt, lastSeenAt, endedAt, process
//   logs/<id>.jsonl      every change, append-only; undo reads it
//
// Every write: lock that docket, re-read, one change, temp file and rename, then
// a line in its log. A docket is history once its conversation has ended or its
// Claude Code process is gone. Where no process is known, it is history when it
// has not been seen for a while. That is only a label: history can still be edited.
//
// `title` is null until someone names the conversation. Item ids are numbers.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withLock } from './lock.mjs';
import { inboxLines } from './inbox.mjs';
import { startTimes } from './process.mjs';
import {
  changeItem, docView, findItem, insertItem, isAnswered, isOpen, parse, removeItem, render, setGoalLine, setTitleLine,
} from './format.mjs';

export { formatDocket, nameOf } from './format.mjs';

export const LIMITS = { text: 60, answer: 120, open: 7, goal: 120, title: 80 };
export const LIVE_MS = 90_000;
// How the pane's message about the owner's changes begins. Never an automatic
// title. mod/hooks/register.tsx keeps its own copy (UPDATE); the two must match.
export const UPDATE_PREFIX = 'Docket update from the owner:';

export class DocketError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DocketError';
    this.code = code;
  }
}

// `data/` beside this checkout, unless DOCKET_DIR says otherwise.
const DEFAULT_DIR = fileURLToPath(new URL('../data', import.meta.url));

export function paths() {
  const root = process.env.DOCKET_DIR || DEFAULT_DIR;
  return { root, sessions: path.join(root, 'sessions') };
}

export const sessionId = () => process.env.CLAUDE_CODE_SESSION_ID || null;

// The id becomes a file name, so nothing that could leave the folder gets through.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

function filesOf(session) {
  if (typeof session !== 'string' || !ID.test(session)) {
    throw new DocketError('bad_input', session ? `"${session}" is not a conversation id.` : 'Which conversation? No id was given.');
  }
  const { root, sessions } = paths();
  return {
    docket: path.join(sessions, `${session}.md`),
    meta: path.join(sessions, `${session}.json`),
    log: path.join(root, 'logs', `${session}.jsonl`),
    lock: path.join(root, '.locks', session),
  };
}

// --- time ---------------------------------------------------------------

let clock = () => new Date();
/** For tests: replace the clock; call with nothing to restore it. */
export const setClock = (fn = () => new Date()) => { clock = fn; };

const now = () => clock().toISOString();

function today() {
  const d = clock();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// --- files --------------------------------------------------------------

const readText = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

// The temp file sits outside sessions/, so a watcher there sees one event.
function writeAtomic(file, text, { sync = true } = {}) {
  const temp = path.join(paths().root, `.docket.${process.pid}.tmp`);
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, text);
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

function readMeta(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    const meta = JSON.parse(text);
    return meta && typeof meta === 'object' ? meta : {};
  } catch { return {}; } // broken by hand: the docket itself still counts
}

const writeMeta = (file, meta, options) => writeAtomic(file, JSON.stringify(meta, null, 2) + '\n', options);

const readLog = (file) => (readText(file) ?? '').split('\n').flatMap((line) => {
  try { return line ? [JSON.parse(line)] : []; } catch { return []; }
});

// `work` is synchronous and gets a check to run just before it saves.
async function locked(files, work) {
  for (const file of [files.docket, files.log, files.lock]) fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    return await withLock(files.lock, work);
  } catch (e) {
    if (e.code === 'busy' && !(e instanceof DocketError)) throw new DocketError('busy', e.message);
    throw e;
  }
}

// --- views --------------------------------------------------------------

const time = (iso) => Date.parse(iso) || 0;

let processCheck = startTimes;
/** For tests: replace the check, (pids) => Map of running pid to start time. */
export const setProcessCheck = (fn = startTimes) => { processCheck = fn; };

const pidsOf = (metas) => metas.flatMap((m) => (m && !m.endedAt && m.process?.pid ? [m.process.pid] : []));
const runningFor = async (...metas) => {
  const pids = pidsOf(metas);
  return pids.length ? processCheck(pids) : new Map();
};

// The start time tells a process from a later one with the same pid. ps rounds to
// a second, on Linux not always the same way.
const sameStart = (a, b) => !a || !b || Math.abs(time(a) - time(b)) <= 2000;
const isRunning = ({ pid, startedAt }, running) => running.has(pid) && sameStart(startedAt, running.get(pid));
const sameProcess = (a, b) => Boolean(a && b) && a.pid === b.pid && sameStart(a.startedAt, b.startedAt);

function sessionView(id, title, meta, running) {
  const { cwd = null, startedAt = null, lastSeenAt = null, endedAt = null } = meta ?? {};
  const live = !endedAt && (meta?.process
    ? isRunning(meta.process, running)
    : Boolean(lastSeenAt) && clock() - time(lastSeenAt) <= LIVE_MS);
  return { id, title, cwd, startedAt, lastSeenAt, endedAt, live };
}

const view = async (id, doc, meta) => ({ session: sessionView(id, doc.title, meta, await runningFor(meta)), ...docView(doc) });

// --- one locked change ----------------------------------------------------

async function transaction(session, work) {
  const files = filesOf(session);
  const { doc, meta, change } = await locked(files, (checkLock) => {
    const source = readText(files.docket);
    let meta = readMeta(files.meta);
    const isNew = !meta;
    const tx = { files, doc: parse(source), log: [] };
    tidy(tx);
    let refusal, change;
    try { change = work(tx); } catch (e) {
      // `work` refuses before it changes anything, so tidying can still be saved.
      if (!(e instanceof DocketError)) throw e;
      refusal = e;
    }
    checkLock();
    const text = render(tx.doc);
    if ((tx.log.length || tx.touched) && text !== source) writeAtomic(files.docket, text);
    if (tx.log.length) {
      fs.appendFileSync(files.log, tx.log.map((e) => JSON.stringify(e) + '\n').join(''));
      if (isNew) writeMeta(files.meta, (meta = { startedAt: now() }));
    }
    if (refusal) throw refusal;
    return { doc: tx.doc, meta, change };
  });
  return { docket: await view(session, doc, meta), change };
}

function record(tx, action, actor, before, after, extra = {}) {
  const entry = { time: now(), actor: actor || 'unknown', action, before, after, ...extra, key: randomUUID().slice(0, 8) };
  tx.log.push(entry);
  return entry;
}

// Nothing to do, so nothing to log or undo.
const noop = (action, actor, before) => ({ time: now(), actor: actor || 'unknown', action, before, after: before, noop: true });

// --- upkeep: lines added or changed by hand -------------------------------

function needsTidy(doc) {
  const seen = new Set();
  return doc.items.some(({ item }) => {
    const odd = !item.id || seen.has(item.id) || (item.state === 'done') !== Boolean(item.doneAt)
      || (item.answer !== null && !item.answeredAt);
    seen.add(item.id);
    return odd;
  });
}

function tidy(tx) {
  if (!needsTidy(tx.doc)) return;
  const seen = new Set();
  for (const line of tx.doc.items) {
    const { item } = line;
    const before = { ...item };
    const isNew = !item.id || seen.has(item.id);
    if (isNew) changeItem(line, { id: nextId(tx) });
    seen.add(item.id);
    if (item.state === 'done' && !item.doneAt) changeItem(line, { doneAt: today() });
    if (item.state !== 'done' && item.doneAt) {
      changeItem(line, { doneAt: null });
      tx.touched = true;
    }
    const newAnswer = item.answer !== null && !item.answeredAt;
    if (newAnswer) changeItem(line, { answeredAt: now(), answeredBy: 'hand' });
    // Before it was typed there was no answer, which is how the inbox knows it is news.
    const was = newAnswer ? { ...before, answer: null, answeredBy: null } : before;
    if (isNew || newAnswer || (item.doneAt && !before.doneAt)) record(tx, 'adopt', 'hand', isNew ? null : was, { ...item });
  }
}

// One past any id ever seen in the docket or its log, so an id is never reused
// and there is no counter to lose.
function nextId(tx) {
  tx.top ??= Math.max(0, ...tx.doc.items.map((l) => l.item.id ?? 0),
    ...[...(readText(tx.files.log) ?? '').matchAll(/"id":(\d+)/g)].map((m) => Number(m[1])));
  return ++tx.top;
}

// --- checks -------------------------------------------------------------

const clean = (value) => String(value ?? '').replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();

function checkLength(text, limit, what) {
  const length = [...text].length;
  if (length > limit) {
    throw new DocketError('too_long', `${what} is ${length} characters; the limit is ${limit}. Shorten it by ${length - limit}.`);
  }
}

function cleanText(value) {
  const text = clean(value).replace(/ \?$/, '?');
  if (!text || text === '?') throw new DocketError('bad_input', 'An item needs some text.');
  checkLength(text, LIMITS.text, 'Item text');
  return text;
}

function checkOwner(owner) {
  if (owner !== 'me' && owner !== 'claude') throw new DocketError('bad_input', 'Owner must be "me" or "claude".');
}

function mustFind(doc, id) {
  const key = clean(id).replace(/^\^/, '');
  const line = /^\d+$/.test(key) && findItem(doc, Number(key));
  if (!line) throw new DocketError('not_found', `No item "${clean(id)}" on this docket.`);
  return line;
}

function checkRoom(doc) {
  const open = doc.items.map((l) => l.item).filter(isOpen);
  if (open.length < LIMITS.open) return;
  const pick = open.find((i) => i.state === 'doing') ?? open[0];
  throw new DocketError('docket_full',
    `This docket already has ${open.length} open items; the limit is ${LIMITS.open}. ` +
    `Finish or drop one first, for example ${pick.id} "${pick.text}".`);
}

// --- reading ----------------------------------------------------------------

export async function read(session) {
  const files = filesOf(session);
  const doc = parse(readText(files.docket));
  if (needsTidy(doc)) return (await transaction(session, () => null)).docket;
  return view(session, doc, readMeta(files.meta));
}

function allIds() {
  let names;
  try { names = fs.readdirSync(paths().sessions); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return [...new Set(names.map((n) => n.match(/^(.+)\.(?:md|json)$/)?.[1]).filter((id) => id && ID.test(id)))];
}

export async function list() {
  const metas = new Map(allIds().map((id) => [id, readMeta(filesOf(id).meta)]));
  const running = await runningFor(...metas.values());
  // Live ones by start, so they do not swap places at every heartbeat.
  const when = (s) => time(s.live ? s.startedAt : s.endedAt ?? s.lastSeenAt ?? s.startedAt);
  return [...metas].map(([id, meta]) => {
    const doc = parse(readText(filesOf(id).docket));
    const items = doc.items.map((l) => l.item);
    const open = items.filter(isOpen);
    return {
      ...sessionView(id, doc.title, meta, running),
      open: open.length,
      forMe: open.filter((i) => i.owner === 'me').length,
      answered: open.filter(isAnswered).length,
      done: items.length - open.length,
    };
  }).sort((a, b) => b.live - a.live || when(b) - when(a) || a.id.localeCompare(b.id));
}

// --- the conversation itself ------------------------------------------------

/**
 * The conversation is alive. `title` is the automatic name: it follows along
 * until someone names the docket (setTitle, or the heading by hand), then stays.
 * `process` is its Claude Code process, { pid, startedAt }: with one, the docket
 * is live for as long as that runs. Without, for 90 seconds.
 */
export async function heartbeat(session, { cwd, title, process: owner } = {}) {
  const files = filesOf(session);
  const known = readMeta(files.meta)?.process;
  // A process that is gone says nothing about a conversation seen just now.
  const gone = !owner && known && !isRunning(known, await processCheck([known.pid])) ? known : null;
  let isNew = false;
  const given = clean(title);
  const auto = given.startsWith(UPDATE_PREFIX) ? '' : [...given].slice(0, LIMITS.title).join('').trim();
  await locked(files, (checkLock) => {
    const old = readMeta(files.meta) ?? {};
    const meta = { ...old, cwd: cwd || old.cwd || null, startedAt: old.startedAt ?? now(), lastSeenAt: now(), endedAt: null };
    if (owner) meta.process = { pid: owner.pid, startedAt: owner.startedAt };
    else if (sameProcess(meta.process, gone)) delete meta.process;
    isNew = Boolean(owner) && (Boolean(old.endedAt) || !sameProcess(old.process, owner));
    checkLock();
    if (auto) {
      const doc = parse(readText(files.docket));
      if (auto !== doc.title && (!doc.title || doc.title === old.autoTitle)) {
        setTitleLine(doc, auto);
        writeAtomic(files.docket, render(doc));
      }
      meta.autoTitle = auto;
    }
    writeMeta(files.meta, meta, { sync: false });
  });
  if (!isNew) return;
  // A process runs one conversation at a time. If it moved on from another one
  // and the hook that should have ended that did not get to it, end it here.
  for (const id of allIds()) {
    const meta = id === session ? null : readMeta(filesOf(id).meta);
    if (meta && !meta.endedAt && sameProcess(meta.process, owner)) await end(id);
  }
}

/**
 * The conversation is over: its docket becomes history. Given the `process` that
 * is leaving, a conversation that is open in another running one stays live.
 */
export async function end(session, { process: owner } = {}) {
  const files = filesOf(session);
  const known = readMeta(files.meta);
  if (!known) return;
  if (owner && known.process && !sameProcess(known.process, owner)
    && isRunning(known.process, await processCheck([known.process.pid]))) return;
  await locked(files, (checkLock) => {
    const meta = readMeta(files.meta);
    checkLock();
    writeMeta(files.meta, { ...meta, endedAt: now() }, { sync: false });
  });
}

/**
 * What others changed on this docket since the last call, as lines for its Claude.
 * Each change is handed out once: `delivered` counts the log entries dealt with.
 */
export async function inbox(session) {
  const files = filesOf(session);
  if (!readMeta(files.meta) && readText(files.docket) === null) return [];
  await read(session); // logs what was typed into the file by hand
  return locked(files, (checkLock) => {
    const log = readLog(files.log);
    const meta = readMeta(files.meta) ?? {};
    const from = Math.min(meta.delivered ?? 0, log.length);
    if (from === log.length) return [];
    checkLock();
    writeMeta(files.meta, { ...meta, delivered: log.length });
    return inboxLines(log.slice(from));
  });
}

// --- changes ----------------------------------------------------------------

export async function add(session, text, { owner = 'claude', ask = false, actor } = {}) {
  text = cleanText(text);
  checkOwner(owner);
  // A decision is by definition waiting on the owner.
  if (ask) owner = 'me';
  return transaction(session, (tx) => {
    checkRoom(tx.doc);
    const item = { id: nextId(tx), text, state: 'open', owner, ask: Boolean(ask), doneAt: null, answer: null, answeredAt: null, answeredBy: null };
    insertItem(tx.doc, item);
    return record(tx, 'add', actor, null, { ...item });
  });
}

function changeOne(session, id, action, actor, fieldsFor) {
  return transaction(session, (tx) => {
    const line = mustFind(tx.doc, id);
    const before = { ...line.item };
    const fields = fieldsFor(line.item, tx.doc);
    if (Object.entries(fields).every(([k, v]) => before[k] === v)) return noop(action, actor, before);
    changeItem(line, fields);
    return record(tx, action, actor, before, { ...line.item });
  });
}

const ACTION = { open: 'reopen', doing: 'start', done: 'done' };

export async function setState(session, id, state, { actor } = {}) {
  if (!Object.hasOwn(ACTION, state)) throw new DocketError('bad_input', 'State must be "open", "doing" or "done".');
  return changeOne(session, id, ACTION[state], actor, (item, doc) => {
    if (state === 'done') return { state, doneAt: item.doneAt ?? today() };
    if (item.state === 'done') checkRoom(doc);
    return { state, doneAt: null };
  });
}

export async function give(session, id, owner, { actor } = {}) {
  checkOwner(owner);
  // Handing over a question without an answer means it is no longer a question.
  return changeOne(session, id, 'give', actor, (item) => ({ owner, ask: item.ask && (owner === 'me' || isAnswered(item)) }));
}

/**
 * Answers a question, which makes it Claude's move. On any other item the text is
 * a comment, and owner and state stay. One per item; empty text takes it back.
 */
export async function answer(session, id, text, { actor } = {}) {
  text = clean(text);
  checkLength(text, LIMITS.answer, 'Answer or comment');
  return changeOne(session, id, 'answer', actor, (item) => {
    const move = (owner) => (item.ask ? { owner } : {});
    if (!text) return { answer: null, answeredAt: null, answeredBy: null, ...move('me') };
    if (text === item.answer) return move('claude');
    // One word, because the file keeps it as a "by:" mark.
    const answeredBy = clean(actor).replace(/ /g, '-') || 'unknown';
    return { answer: text, answeredAt: now(), answeredBy, ...move('claude') };
  });
}

export async function edit(session, id, text, { actor } = {}) {
  text = cleanText(text);
  return changeOne(session, id, 'edit', actor, () => ({ text }));
}

const SET_LINE = { goal: setGoalLine, title: setTitleLine };

function setHead(session, key, value, limit, actor) {
  const text = clean(value) || null;
  if (text) checkLength(text, limit, key === 'goal' ? 'Goal' : 'Title');
  return transaction(session, (tx) => {
    const before = { [key]: tx.doc[key] };
    if (text === before[key]) return noop(key, actor, before);
    SET_LINE[key](tx.doc, text);
    return record(tx, key, actor, before, { [key]: text });
  });
}

/** Empty text clears the goal. */
export const setGoal = async (session, text, { actor } = {}) => setHead(session, 'goal', text, LIMITS.goal, actor);

/** Logged and undone like any other change; empty text clears the title. */
export const setTitle = async (session, title, { actor } = {}) => setHead(session, 'title', title, LIMITS.title, actor);

export async function drop(session, id, { actor } = {}) {
  return transaction(session, (tx) => {
    const line = mustFind(tx.doc, id);
    const at = tx.doc.items.indexOf(line);
    removeItem(tx.doc, line);
    return record(tx, 'drop', actor, { ...line.item }, null, { at });
  });
}

// What each action changed, so undo puts back only that and leaves later hand
// edits to the rest of the line alone.
const FIELDS = {
  start: ['state', 'doneAt'], done: ['state', 'doneAt'], reopen: ['state', 'doneAt'],
  give: ['owner', 'ask'], edit: ['text'], answer: ['answer', 'answeredAt', 'answeredBy', 'owner'],
};
const UNDOABLE = new Set(['add', 'drop', 'goal', 'title', ...Object.keys(FIELDS)]);

/** Reverses this docket's latest change that is not undone yet, whoever made it. */
export async function undo(session, { actor } = {}) {
  return transaction(session, (tx) => {
    const log = readLog(tx.files.log);
    const undone = new Set(log.map((e) => e.undoes).filter(Boolean));
    const entry = log.findLast((e) => UNDOABLE.has(e.action) && !undone.has(e.key));
    if (!entry) throw new DocketError('nothing_to_undo', 'Nothing to undo on this docket.');

    const line = findItem(tx.doc, (entry.before ?? entry.after).id);
    let before = line ? { ...line.item } : null;
    let after = null;
    if (SET_LINE[entry.action]) {
      before = { [entry.action]: tx.doc[entry.action] };
      after = entry.before;
      SET_LINE[entry.action](tx.doc, after[entry.action]);
    } else if (entry.action === 'add') {
      if (line) removeItem(tx.doc, line);
    } else if (line) {
      const fields = FIELDS[entry.action] ?? Object.keys(entry.before);
      changeItem(line, Object.fromEntries(fields.map((k) => [k, entry.before[k]])));
      after = { ...line.item };
    } else {
      // Dropped, or deleted by hand since: bring it back as it was.
      after = { ...entry.before };
      insertItem(tx.doc, { ...after }, entry.at);
    }
    return record(tx, 'undo', actor, before, after, {
      undoes: entry.key, undid: { action: entry.action, actor: entry.actor },
    });
  });
}

// --- bringing in an older list ------------------------------------------------

/**
 * For the migration script. Creates a finished docket from Markdown. If it is
 * already there, only items whose text it lacks are added, so a second run adds
 * nothing. Returns how many items went in.
 */
export async function importDocket(session, source, { startedAt, endedAt }) {
  const files = filesOf(session);
  const added = await locked(files, (checkLock) => {
    const old = readText(files.docket);
    const incoming = parse(source);
    const doc = old === null ? incoming : parse(old);
    let count = incoming.items.length;
    if (old !== null) {
      const have = new Set(doc.items.map((l) => l.item.text));
      const missing = incoming.items.filter((l) => !have.has(l.item.text));
      const tx = { files, doc };
      for (const { item } of missing) insertItem(doc, { ...item, id: nextId(tx) });
      count = missing.length;
    }
    checkLock();
    if (count || old === null) writeAtomic(files.docket, render(doc));
    if (!readMeta(files.meta)) writeMeta(files.meta, { cwd: null, startedAt, lastSeenAt: endedAt, endedAt });
    return count;
  });
  await read(session); // fills in ids and dates that were missing
  return added;
}
