import { follow, retrying } from './live.js';

const LIMIT = 60;
const ANSWER_LIMIT = 120;
const $ = (sel, root = document) => root.querySelector(sel);
const phone = matchMedia('(max-width: 699px)');
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const touch = matchMedia('(pointer: coarse)');

const DONE_SHOWN = 3;
const DONE_MANY = 5; // up to this many are simply shown
const FIRST = 12; // history rows on arrival, and how many more each time
let board = { now: [], past: [], counts: {}, total: 0 };
let limit = FIRST;
const opened = new Set(); // history dockets unfolded by hand
const worked = new Set(); // dockets and items changed under this filter: they stay put until it changes
let filter = sessionStorage.getItem('filter') || (phone.matches ? 'me' : 'all');

// --- marks ------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

// Square: the owner's. Circle: Claude's. ?: a question, red while it waits for an answer.
// Half full: in progress. Tick: done.
function mark({ owner, state = 'open', ask = false, answer = null }) {
  const mine = owner === 'me';
  const parts = [];
  if (state === 'doing') {
    parts.push(svg('path', { class: 'half', d: mine ? 'M2.5 10h15v7.5h-15z' : 'M2.25 10h15.5a7.75 7.75 0 0 1-15.5 0z' }));
  }
  parts.push(mine
    ? svg('rect', { class: 'edge', x: 2.5, y: 2.5, width: 15, height: 15, rx: 1 })
    : svg('circle', { class: 'edge', cx: 10, cy: 10, r: 7.75 }));
  if (state === 'done') parts.push(svg('path', { class: 'tick', d: 'M6.2 10.4l2.6 2.7 5-6' }));
  else if (ask) parts.push(svg('text', { x: 10, y: 15.2 }, '?'));
  return svg('svg', { class: `mark${ask && state !== 'done' ? (answer ? ' answered' : ' ask') : ''}`, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, ...parts);
}

const plus = () => svg('svg', { class: 'mark plus', viewBox: '0 0 20 20', 'aria-hidden': 'true' },
  svg('path', { class: 'tick', d: 'M10 4v12M4 10h12' }));

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// --- talking to the server ----------------------------------------------------

async function send(action, body = {}) {
  let res;
  try {
    res = await fetch(`api/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Docket cannot be reached. Nothing was changed.');
  }
  const reply = await res.json().catch(() => ({ message: 'Docket could not do that.' }));
  if (!res.ok) throw new Error(reply.message);
  shownFetch = lastFetch; // a board fetched before this change is out of date
  worked.add(body.session);
  const { docket } = reply;
  board.now = board.now.map((d) => (d.session.id === docket.session.id ? docket : d));
  for (const entry of board.past) {
    if (entry.id !== docket.session.id) continue;
    if (entry.docket) entry.docket = docket;
    entry.title = docket.session.title;
  }
  render();
  refresh();
  return reply.undo;
}

// The board is always fetched whole for this page: its filter, its unfolded
// dockets, its length of history. The server only says when to ask again.
let lastFetch = 0;
let shownFetch = 0;
const refresh = retrying(load);
async function load() {
  const mine = ++lastFetch;
  const open = new Set([...opened, ...(filter === 'all' ? [] : [...worked].filter((id) => slips.has(id)))]);
  const query = new URLSearchParams({ view: filter, history: limit, open: [...open].join(',') });
  try {
    const res = await fetch(`api/board?${query}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return false;
    const next = await res.json();
    if (mine <= shownFetch) return true; // a later answer is already up
    shownFetch = mine;
    board = next;
  } catch { return mine <= shownFetch; } // false asks for another try
  // A docket you are writing in stays open when its conversation ends.
  const ended = board.past.filter((p) => !p.docket && slips.get(p.id)?.node.dataset.form === 'live' && slips.get(p.id).inUse());
  if (ended.length) {
    for (const p of ended) opened.add(p.id);
    return load();
  }
  render();
  return true;
}

// One change, then its undo toast. A refusal is shown in the store's own words.
async function change(action, body, said) {
  try {
    const undo = await send(action, body);
    toast(said, undo && [{ session: body.session, key: undo }]);
    return true;
  } catch (err) {
    toast(err.message);
    render(true);
    return false;
  }
}

// --- undo toast ---------------------------------------------------------------

const toastBox = $('#toast');
const undoButton = $('button', toastBox);
let toastTimer;
let undos;
function toast(text, keys) {
  $('span', toastBox).textContent = text;
  undos = keys;
  undoButton.hidden = !keys;
  toastBox.classList.add('up');
  startToastTimer();
}
function startToastTimer() {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastBox.classList.remove('up'), 6500);
}
for (const type of ['pointerenter', 'focusin']) toastBox.addEventListener(type, () => clearTimeout(toastTimer));
for (const type of ['pointerleave', 'focusout']) toastBox.addEventListener(type, startToastTimer);
undoButton.addEventListener('click', async () => {
  const steps = undos;
  undoButton.hidden = true;
  try {
    for (const step of steps) await send('undo', step);
    toast('Undone');
  } catch (err) {
    toast(err.message);
  }
});

// --- the dockets ----------------------------------------------------------------

const slips = new Map(); // session id -> slip
const itemKey = (session, id) => `${session} ${id}`;
const matches = (item) => filter === 'all' || item.owner === filter;
const nameOf = ({ title, cwd, id }) => title || cwd?.split('/').filter(Boolean).pop() || id.slice(0, 8);

const DAY = 86_400_000;
function dateOf({ endedAt, lastSeenAt, startedAt }) {
  const at = new Date(endedAt || lastSeenAt || startedAt || NaN);
  if (Number.isNaN(at.getTime())) return '';
  const now = new Date();
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(at.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

// After a tap, lines hold their place for a moment so the next tap lands where
// it was aimed; then they glide to their new order.
let holdUntil = 0;
let holdTimer;
function hold() {
  holdUntil = Date.now() + 900;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => render(), 920);
}

function render(force = false) {
  const here = new Set([...board.now.map((d) => d.session.id), ...board.past.map((p) => p.id)]);
  for (const [id, slip] of slips) {
    if (!here.has(id)) { slip.node.remove(); slips.delete(id); }
  }
  const lay = (root, id, i, fill) => {
    let slip = slips.get(id);
    if (!slip) slips.set(id, slip = makeSlip(id));
    fill(slip);
    if (root.children[i] !== slip.node) {
      const focused = slip.node.contains(document.activeElement) ? document.activeElement : null;
      root.insertBefore(slip.node, root.children[i] ?? null);
      focused?.focus({ preventScroll: true });
    }
  };
  board.now.forEach((d, i) => lay($('#now'), d.session.id, i, (slip) => fillSlip(slip, 'live', d.session, d, force)));
  board.past.forEach((p, i) => lay($('#past'), p.id, i, (slip) => {
    const form = p.docket && opened.has(p.id) ? 'open' : p.docket && filter !== 'all' ? 'part' : 'row';
    fillSlip(slip, form, p, p.docket, force);
  }));

  // A field can only be measured once its slip is on the page.
  document.querySelectorAll('.reply textarea').forEach(fitReply);
  $('main').removeAttribute('aria-busy');
  $('#past').dataset.view = filter;
  $('#now-none').hidden = board.now.length > 0;
  $('#now-none').textContent = 'No conversation is open';
  $('#history').hidden = !board.past.length && filter === 'all';
  $('#past-none').hidden = board.past.length > 0;
  $('#past-none').textContent = filter === 'me' ? 'Nothing left for you' : 'Nothing left with Claude';
  $('#older').hidden = board.past.length >= board.total;
  for (const node of document.querySelectorAll('[data-count]')) node.textContent = board.counts[node.dataset.count] ?? '';

  if (sheet.open) {
    const item = findItem(sheetSession, sheetId);
    if (item) fillSheet(item); else sheet.close();
  }
}

// One node for a docket in all its forms, so a draft or the focus survives a change of form:
//   live  a slip under Now          open  a history slip, unfolded
//   row   one line of history       part  that line with the items the filter asks for
function makeSlip(id) {
  const node = el('section', 'slip');
  node.innerHTML = '<h3 class="line"><button type="button" aria-expanded="false"><i></i><span class="name"></span><span class="meta"><span class="when"></span><span class="tally"></span></span></button></h3>'
    + '<div class="head"><button type="button" class="box fold" aria-expanded="true" aria-label="Fold away"></button><h3><button type="button" class="name" aria-haspopup="dialog"></button></h3></div>'
    + '<p class="goal"></p><p class="when dated"></p><ul></ul><p class="none"></p><button type="button" class="more"></button>'
    + '<form class="add"><button type="button" class="box" data-toggle-owner></button>'
    + '<input placeholder="Add" autocomplete="off" enterkeyhint="done"><output class="count"></output></form>'
    + '<details class="unparsed"><summary></summary><ul></ul></details>';
  const line = $('.line button', node);
  const fold = $('.fold', node);
  const form = $('form', node);
  const input = $('input', form);
  fold.append(svg('svg', { class: 'mark', viewBox: '0 0 20 20', 'aria-hidden': 'true' }, svg('path', { class: 'tick', d: 'M5 12.5l5-5 5 5' })));
  line.addEventListener('click', async () => {
    opened.add(id);
    await refresh();
    if (document.activeElement === document.body || document.activeElement === line) fold.focus({ preventScroll: true });
  });
  fold.addEventListener('click', () => {
    opened.delete(id);
    render();
    line.focus({ preventScroll: true });
    refresh();
  });
  $('.head .name', node).addEventListener('click', () => openDocketSheet(id, node));
  const composer = compose(form, input);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!tidy(input.value) || form.classList.contains('sending')) return;
    form.classList.add('sending');
    const item = composer.value();
    const ok = await change('add', { session: id, ...item }, item.owner === 'me' ? 'Added' : 'Added for Claude');
    form.classList.remove('sending');
    if (ok) composer.clear();
  });
  const more = $('.more', node);
  more.addEventListener('click', () => {
    const last = slip.ul.children.length;
    slip.allDone = true;
    render();
    slip.ul.children[last]?.querySelector('.words').focus({ preventScroll: true });
  });
  const inUse = () => Boolean(tidy(input.value)) || node.querySelector('.reply.dirty') || node.contains(document.activeElement)
    || (sheet.open && sheetSession === id) || (docketSheet.open && docketSession === id);
  const slip = { id, node, line, input, composer, inUse, more, allDone: false, ul: $('ul', node), none: $('.none', node), rows: new Map() };
  return slip;
}

function tally(node, { open, forMe, answered, done }) {
  const parts = [open && `${open} open`, forMe && `${forMe} for you`, answered && `${answered} answered`, done && `${done} done`].filter(Boolean);
  node.replaceChildren(...parts.flatMap((text, i) => [i ? el('span', 'dot', '·') : '', text.endsWith('you') ? el('b', '', text) : text]));
}

function fillSlip(slip, form, session, docket, force) {
  const { node, line } = slip;
  const name = nameOf(session);
  const full = form === 'live' || form === 'open';
  node.dataset.form = form;
  node.setAttribute('aria-label', name);
  $('.line', node).hidden = full;
  $('.head', node).hidden = !full;
  for (const part of ['.goal', '.dated', 'ul', '.none', '.more', '.add', '.unparsed']) $(part, node).hidden = !full;
  $('.dated', node).hidden = form !== 'open';
  $('.fold', node).hidden = form === 'live';
  for (const place of node.querySelectorAll('.name')) place.textContent = name;
  $('.head .name', node).title = 'Title and goal';
  slip.input.setAttribute('aria-label', `Add to ${name}`);
  if (form !== 'live') {
    for (const place of node.querySelectorAll('.when')) place.textContent = dateOf(session);
    line.classList.toggle('waiting', session.forMe > 0);
    const at = form === 'row' && session.open ? (session.ask ? 'ask' : session.forMe ? 'me' : 'claude') : '';
    if (line.dataset.mark !== at) {
      line.dataset.mark = at;
      line.firstChild.replaceChildren(...(at ? [mark({ owner: at === 'claude' ? at : 'me', ask: at === 'ask' })] : []));
    }
    $('.tally', node).hidden = form !== 'row';
    tally($('.tally', node), session);
  }
  if (form === 'row') return;
  slip.ul.hidden = false;
  const goal = $('.goal', node);
  goal.textContent = docket.goal || '';
  goal.hidden = !full || !docket.goal;
  const bad = docket.unparsed ?? [];
  const box = $('.unparsed', node);
  box.hidden = !full || !bad.length;
  $('summary', box).textContent = bad.length === 1 ? '1 line could not be read' : `${bad.length} lines could not be read`;
  $('ul', box).replaceChildren(...bad.map((b) => el('li', '', `Line ${b.line}: ${b.text}`)));
  fillItems(slip, docket, full, force);
}

function fillItems(slip, docket, full, force) {
  // A line you are writing under stays, even if it just stopped matching the filter.
  const writing = (id) => {
    const row = slip.rows.get(id);
    return Boolean(row?.querySelector('.reply.dirty') || row?.querySelector('.reply')?.contains(document.activeElement));
  };
  let items = docket.items.filter((item) => matches(item) || worked.has(itemKey(slip.id, item.id)) || writing(item.id));
  // Finished lines pile up in a long conversation: the last few show, the rest on request.
  const settled = items.filter((item) => item.state === 'done' && !worked.has(itemKey(slip.id, item.id)))
    .sort((a, b) => String(b.doneAt).localeCompare(String(a.doneAt)) || b.id - a.id);
  const spare = new Set(!full ? settled : slip.allDone || settled.length <= DONE_MANY ? [] : settled.slice(DONE_SHOWN));
  items = items.filter((item) => !spare.has(item));
  slip.more.hidden = !full || !spare.size;
  slip.more.textContent = `${spare.size} more done`;
  const { rows, ul } = slip;
  if (Date.now() < holdUntil) {
    const at = new Map([...ul.children].map((row, i) => [row.dataset.id, i]));
    items = items.map((item, i) => [item, at.get(String(item.id)) ?? 100 + i]).sort((a, b) => a[1] - b[1]).map(([item]) => item);
  }

  const before = new Map([...rows].map(([id, row]) => [id, row.getBoundingClientRect().top - ul.getBoundingClientRect().top]));
  const keep = new Set(items.map((i) => i.id));
  for (const [id, row] of rows) if (!keep.has(id)) { row.remove(); rows.delete(id); }
  items.forEach((item, i) => {
    let row = rows.get(item.id);
    if (!row) rows.set(item.id, row = makeRow(slip.id, item.id));
    fillRow(row, item, force);
    if (ul.children[i] !== row) {
      const focused = row.contains(document.activeElement) ? document.activeElement : null;
      ul.insertBefore(row, ul.children[i] ?? null);
      focused?.focus({ preventScroll: true });
    }
  });
  for (const input of ul.querySelectorAll('.reply textarea')) fitReply(input);
  if (!calm.matches) {
    const top = ul.getBoundingClientRect().top;
    for (const [id, row] of rows) {
      const moved = before.has(id) ? before.get(id) - (row.getBoundingClientRect().top - top) : 0;
      if (Math.abs(moved) > 1) row.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], { duration: 220, easing: 'ease-out' });
    }
  }
  slip.none.hidden = !full || items.length > 0;
  slip.none.textContent = { all: 'Nothing yet', me: 'Nothing here is yours', claude: 'Nothing with Claude' }[filter];
}

function makeRow(session, id) {
  const row = el('li', 'item');
  row.dataset.id = id;
  const box = el('button', 'box');
  const words = el('button', 'words');
  box.type = words.type = 'button';
  words.setAttribute('aria-haspopup', 'dialog');
  words.append(el('span'));
  const reply = makeReply(session, id, words);
  row.append(box, words, reply);

  let timer;
  let held = false;
  let from;
  const release = () => { clearTimeout(timer); row.classList.remove('held'); };
  row.addEventListener('pointerdown', (event) => {
    held = false;
    if (event.button !== 0 || reply.contains(event.target)) return;
    from = [event.clientX, event.clientY];
    timer = setTimeout(() => { held = true; row.classList.add('held'); openSheet(session, id, row); }, 450);
  });
  row.addEventListener('pointermove', (event) => {
    if (from && Math.hypot(event.clientX - from[0], event.clientY - from[1]) > 10) release();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(type, release);
  row.addEventListener('contextmenu', (event) => { if (reply.contains(event.target)) return; event.preventDefault(); release(); openSheet(session, id, row); });
  row.addEventListener('click', (event) => {
    if (held) { held = false; event.preventDefault(); return; }
    if (reply.contains(event.target)) return;
    if (event.target.closest('.words')) return openSheet(session, id, row);
    const item = findItem(session, id);
    if (item) setState(session, item, item.state === 'done' ? 'open' : 'done');
  });
  return row;
}

function fillRow(row, item, force) {
  const looks = JSON.stringify([item.text, item.state, item.owner, item.ask, item.answer]);
  if (!force && row.dataset.looks === looks) return;
  row.dataset.looks = looks;
  row.dataset.state = item.state;
  row.dataset.owner = item.owner;
  const [box, words, reply] = row.children;
  fillReply(reply, item);
  box.replaceChildren(mark(item));
  box.setAttribute('aria-label', `${item.state === 'done' ? 'Reopen' : 'Mark done'}: ${item.text}`);
  words.firstChild.textContent = item.text;
  words.setAttribute('aria-label', [
    item.text,
    item.owner === 'me' ? 'yours' : 'Claude’s',
    item.ask && item.state !== 'done' && (item.answer ? 'answered' : 'waiting on your answer'),
    { doing: 'in progress', done: 'done' }[item.state],
  ].filter(Boolean).join(', '));
}

// --- the line under an item: an answer or a comment, written and kept in the same field ---

function makeReply(session, id, words) {
  const form = el('form', 'reply');
  form.innerHTML = '<textarea rows="1" autocomplete="off" enterkeyhint="done"></textarea>'
    + '<button type="submit"><span></span><output class="count"></output></button>';
  const input = $('textarea', form);
  input.addEventListener('input', () => refreshReply(form));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') { event.preventDefault(); form.requestSubmit(); }
    if (event.key === 'Escape') { input.value = input.dataset.was; refreshReply(form); }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = tidy(input.value);
    if (form.classList.contains('sending')) return;
    if (text === input.dataset.was) return input.blur();
    form.classList.add('sending');
    hold();
    worked.add(itemKey(session, id));
    const asked = findItem(session, id)?.ask;
    const ok = await change('answer', { session, id, text },
      asked ? (text ? 'Answered' : 'Answer cleared') : (text ? 'Comment saved' : 'Comment removed'));
    form.classList.remove('sending');
    if (!ok) return;
    const item = findItem(session, id);
    if (item) { input.value = item.answer ?? ''; refreshReply(form); }
    if (document.activeElement === input || form.contains(document.activeElement)) {
      if (touch.matches) document.activeElement.blur(); // puts the keyboard away
      else words.focus({ preventScroll: true });
    }
  });
  return form;
}

function fillReply(form, item) {
  const input = $('textarea', form);
  const now = item.answer ?? '';
  form.hidden = item.state === 'done' && !now;
  form.classList.toggle('note', !item.ask);
  input.placeholder = item.ask ? 'Answer' : 'Comment';
  form.classList.toggle('given', Boolean(now));
  input.setAttribute('aria-label', `Your ${item.ask ? 'answer' : 'comment'}: ${item.text}`);
  // Changed elsewhere: follow it, unless you are in the middle of writing.
  if (input.dataset.was === undefined || tidy(input.value) === input.dataset.was) input.value = now;
  input.dataset.was = now;
  refreshReply(form);
}

function refreshReply(form) {
  const input = $('textarea', form);
  const button = $('button', form);
  const dirty = tidy(input.value) !== input.dataset.was;
  form.classList.toggle('dirty', dirty);
  button.firstChild.textContent = tidy(input.value) ? 'Save' : 'Clear';
  showCount($('.count', form), input.value, ANSWER_LIMIT);
  fitReply(input);
}
function fitReply(input) {
  const { value } = input;
  const width = input.clientWidth;
  if (!width || (input.fitted === value && input.fittedAt === width)) return;
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  input.fitted = value;
  input.fittedAt = width;
}
let fitWidth = innerWidth;
addEventListener('resize', () => {
  if (innerWidth === fitWidth) return;
  fitWidth = innerWidth;
  document.querySelectorAll('.reply textarea').forEach(fitReply);
});

const docketOf = (session) => board.now.find((d) => d.session.id === session) ?? board.past.find((p) => p.id === session)?.docket;
const findItem = (session, id) => docketOf(session)?.items.find((i) => i.id === id);

function setState(session, item, state) {
  hold();
  worked.add(itemKey(session, item.id));
  const row = slips.get(session)?.rows.get(item.id);
  if (row) fillRow(row, { ...item, state }); // shown at once; the reply confirms or corrects it
  return change('state', { session, id: item.id, state }, { open: 'Reopened', doing: 'In progress', done: 'Done' }[state]);
}

// --- writing an item: the mark previews what you are about to add ----------------

const tidy = (text) => text.replace(/\s+/g, ' ').trim();

function showCount(output, text, limit = LIMIT) {
  const n = [...tidy(text)].length;
  output.textContent = n ? `${n} / ${limit}` : '';
  output.classList.toggle('over', n > limit);
  return n;
}

function compose(root, input) {
  const box = $('[data-toggle-owner]', root);
  const count = $('.count', root);
  let owner = null; // null follows the filter
  const value = () => {
    const text = tidy(input.value);
    const ask = text.endsWith('?');
    return { text, ask, owner: ask ? 'me' : owner ?? (filter === 'claude' ? 'claude' : 'me') };
  };
  const refresh = () => {
    const item = value();
    box.replaceChildren(mark(item), ...(root.matches('.add') ? [plus()] : []));
    box.setAttribute('aria-label', item.ask ? 'A question for you' : item.owner === 'me' ? 'Yours; tap to give to Claude' : 'Claude’s; tap to make yours');
    root.classList.toggle('busy', Boolean(item.text));
    showCount(count, input.value);
  };
  box.addEventListener('mousedown', (event) => event.preventDefault()); // keep the keyboard up
  box.addEventListener('click', () => {
    if (root.matches('.add:not(:focus-within, .busy)')) return input.focus(); // the plus
    owner = value().owner === 'me' ? 'claude' : 'me';
    refresh();
  });
  input.addEventListener('input', refresh);
  refresh();
  return { value, refresh, clear() { input.value = ''; owner = null; refresh(); } };
}

// --- sheet: everything else you can do to a line ----------------------------------

const sheet = $('#sheet');
const sheetText = $('#sheet-text');
let sheetSession;
let sheetId;

function openSheet(session, id, row) {
  const item = findItem(session, id);
  if (!item || sheet.open) return;
  sheetSession = session;
  sheetId = id;
  sheetText.value = item.text;
  $('#sheet-docket').textContent = nameOf(docketOf(session).session);
  $('.problem', sheet).textContent = '';
  fillSheet(item);
  sheet.showModal();
  place(sheet, row);
  if (touch.matches) $('#sheet-state [aria-pressed="true"]').focus();
  else { sheetText.focus(); sheetText.select(); }
}

function fillSheet(item) {
  if (sheetText.dataset.was !== item.text) {
    // Reworded elsewhere while open: follow it unless you are mid-edit.
    if (sheetText.value === sheetText.dataset.was) sheetText.value = item.text;
    sheetText.dataset.was = item.text;
  }
  for (const button of sheet.querySelectorAll('[data-state]')) {
    button.firstElementChild.replaceChildren(mark({ ...item, state: button.dataset.state }));
    button.setAttribute('aria-pressed', button.dataset.state === item.state);
  }
  for (const button of sheet.querySelectorAll('[data-owner]')) {
    button.firstElementChild.replaceChildren(mark({ owner: button.dataset.owner }));
    button.setAttribute('aria-pressed', button.dataset.owner === item.owner);
  }
  refreshSheet();
}

function refreshSheet() {
  const dirty = tidy(sheetText.value) !== sheetText.dataset.was;
  showCount($('.count', sheet), sheetText.value);
  $('#sheet-save').disabled = !dirty;
  for (const button of sheet.querySelectorAll('.choices button, #sheet-drop')) button.disabled = dirty;
}

// Beside the line on a desktop; the stylesheet pins it to the bottom on a phone.
function place(dialog, anchor) {
  const at = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = dialog;
  dialog.style.setProperty('--x', `${Math.max(12, Math.min(at.left, innerWidth - w - 12))}px`);
  dialog.style.setProperty('--y', `${Math.max(12, Math.min(at.top - 8, innerHeight - h - 12))}px`);
}

sheetText.addEventListener('input', refreshSheet);
sheetText.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); $('#sheet-form').requestSubmit(); }
});
$('#sheet-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (tidy(sheetText.value) === sheetText.dataset.was) return sheet.close();
  try {
    const session = sheetSession;
    const undo = await send('edit', { session, id: sheetId, text: sheetText.value });
    sheet.close();
    toast('Reworded', undo && [{ session, key: undo }]);
  } catch (err) {
    $('.problem', sheet).textContent = err.message; // the wording stays put to be shortened
  }
});
$('#sheet-state').addEventListener('click', (event) => {
  const state = event.target.closest('button')?.dataset.state;
  const item = findItem(sheetSession, sheetId);
  if (!state || !item) return;
  sheet.close();
  if (state !== item.state) setState(sheetSession, item, state);
});
$('#sheet-owner').addEventListener('click', (event) => {
  const owner = event.target.closest('button')?.dataset.owner;
  const item = findItem(sheetSession, sheetId);
  if (!owner || !item) return;
  sheet.close();
  if (owner !== item.owner) change('give', { session: sheetSession, id: item.id, owner }, owner === 'me' ? 'Now yours' : 'Given to Claude');
});
$('#sheet-drop').addEventListener('click', () => {
  sheet.close();
  change('drop', { session: sheetSession, id: sheetId }, 'Dropped');
});

// --- title and goal ---------------------------------------------------------------

const docketSheet = $('#docket-sheet');
const titleInput = $('#docket-title');
const goalInput = $('#docket-goal');
let docketSession;

function openDocketSheet(id, node) {
  const { session, goal } = docketOf(id);
  docketSession = id;
  titleInput.value = titleInput.dataset.was = session.title || '';
  titleInput.placeholder = nameOf({ ...session, title: '' });
  goalInput.value = goalInput.dataset.was = goal || '';
  $('.problem', docketSheet).textContent = '';
  docketSheet.showModal();
  place(docketSheet, node);
  if (touch.matches) $('[data-close]', docketSheet).focus();
  else { titleInput.focus(); titleInput.select(); }
}
titleInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && touch.matches && !event.isComposing) { event.preventDefault(); goalInput.focus(); }
});
$('#docket-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const session = docketSession;
  const steps = [];
  const title = tidy(titleInput.value);
  const goal = tidy(goalInput.value);
  const renamed = title && title !== titleInput.dataset.was; // left empty, the title stays
  const aimed = goal !== goalInput.dataset.was;
  try {
    if (renamed) {
      steps.unshift(await send('title', { session, title }));
      titleInput.dataset.was = title;
    }
    if (aimed) steps.unshift(await send('goal', { session, text: goal }));
    docketSheet.close();
    const keys = steps.filter(Boolean).map((key) => ({ session, key }));
    if (steps.length) toast(renamed && aimed ? 'Title and goal changed' : renamed ? 'Renamed' : 'Goal changed', keys.length ? keys : null);
  } catch (err) {
    $('.problem', docketSheet).textContent = err.message;
  }
});

for (const dialog of [sheet, docketSheet]) {
  let downOutside = false;
  const outside = (event) => {
    const box = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
  };
  dialog.addEventListener('pointerdown', (event) => { downOutside = outside(event); });
  // Only a press that also began outside closes it; a long-press ends over the backdrop.
  dialog.addEventListener('click', (event) => { if (downOutside && outside(event)) dialog.close(); });
  $('[data-close]', dialog).addEventListener('click', () => dialog.close());
}

// --- filter -----------------------------------------------------------------------

for (const slot of document.querySelectorAll('[data-glyph]')) slot.replaceChildren(mark({ owner: slot.dataset.glyph }));
for (const radio of document.querySelectorAll('[name="filter"]')) {
  radio.checked = radio.value === filter;
  radio.addEventListener('change', () => {
    filter = radio.value;
    sessionStorage.setItem('filter', filter);
    worked.clear();
    for (const slip of slips.values()) slip.composer.refresh();
    refresh();
  });
}
$('#older').addEventListener('click', () => { limit = board.past.length + FIRST * 2; refresh(); });

// --- live updates -------------------------------------------------------------------

const offline = $('#offline');
follow({
  url: 'api/events',
  refresh,
  version: () => board.version,
  status: (text) => { offline.textContent = text; },
});

// Keep sheets and the toast above the on-screen keyboard.
const view = window.visualViewport;
if (view) {
  const lift = () => {
    const covered = Math.round(innerHeight - view.height - view.offsetTop);
    document.documentElement.style.setProperty('--lift', `${covered > 80 ? covered : 0}px`);
  };
  view.addEventListener('resize', lift);
  view.addEventListener('scroll', lift);
}
