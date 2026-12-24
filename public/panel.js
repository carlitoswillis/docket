const LIMIT = 60;
const $ = (sel, root = document) => root.querySelector(sel);
const phone = matchMedia('(max-width: 699px)');
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const touch = matchMedia('(pointer: coarse)');

let docket = { topics: [], unparsed: [] };
let filter = sessionStorage.getItem('filter') || (phone.matches ? 'me' : 'all');

// --- marks ------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

// Square: the owner's. Circle: Claude's. ?: a question. Half full: in progress. Tick: done.
function mark({ owner, state = 'open', ask = false }) {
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
  return svg('svg', { class: `mark${ask && state !== 'done' ? ' ask' : ''}`, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, ...parts);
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
  docket = reply.docket;
  render();
  return reply.change;
}

// One change, then its undo toast. A refusal is shown in the store's own words.
async function change(action, body, said) {
  try {
    const done = await send(action, body);
    if (done?.key) toast(said, done.key);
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
let undoKey;
function toast(text, key) {
  $('span', toastBox).textContent = text;
  undoKey = key;
  undoButton.hidden = !key;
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
  const key = undoKey;
  undoButton.hidden = true;
  try {
    await send('undo', { key });
    toast('Undone');
  } catch (err) {
    toast(err.message);
  }
});

// --- the list -------------------------------------------------------------------

const list = $('#topics');
const slips = new Map(); // topic name -> { node, ul, none, rows, ... }
const shown = (item) => filter === 'all' || item.owner === filter;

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
  const names = new Set(docket.topics.map((t) => t.name));
  for (const [name, slip] of slips) {
    if (!names.has(name)) { slip.node.remove(); slips.delete(name); }
  }
  docket.topics.forEach((topic, i) => {
    let slip = slips.get(topic.name);
    if (!slip) slips.set(topic.name, slip = makeSlip(topic.name));
    fillSlip(slip, topic, force);
    if (list.children[i] !== slip.node) list.insertBefore(slip.node, list.children[i] ?? null);
  });
  list.removeAttribute('aria-busy');

  const open = docket.topics.flatMap((t) => t.items).filter((i) => i.state !== 'done');
  for (const node of document.querySelectorAll('[data-count]')) {
    const who = node.dataset.count;
    node.textContent = open.filter((i) => who === 'all' || i.owner === who).length;
  }

  const bad = docket.unparsed;
  const box = $('#unparsed');
  box.hidden = !bad.length;
  $('summary', box).textContent = bad.length === 1 ? '1 line in docket.md could not be read' : `${bad.length} lines in docket.md could not be read`;
  $('ul', box).replaceChildren(...bad.map((b) => el('li', '', `Line ${b.line}: ${b.text}`)));

  if (sheet.open) {
    const item = findItem(sheetId);
    if (item) fillSheet(item); else sheet.close();
  }
}

function makeSlip(name) {
  const node = el('section', 'slip');
  const head = el('h2', '', name);
  const goal = el('p', 'goal');
  const ul = el('ul');
  const none = el('p', 'none');
  const form = el('form', 'add');
  node.setAttribute('aria-label', name);
  form.innerHTML = '<button type="button" class="box" data-toggle-owner></button>'
    + '<input placeholder="Add" autocomplete="off" enterkeyhint="done"><output class="count"></output>';
  node.append(head, goal, ul, none, form);
  const input = $('input', form);
  input.setAttribute('aria-label', `Add to ${name}`);
  const composer = compose(form, input);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!tidy(input.value) || form.classList.contains('sending')) return;
    form.classList.add('sending');
    const item = composer.value();
    const ok = await change('add', { topic: name, ...item }, item.owner === 'me' ? 'Added' : 'Added for Claude');
    form.classList.remove('sending');
    if (ok) composer.clear();
  });
  return { node, goal, ul, none, composer, rows: new Map() };
}

function fillSlip(slip, topic, force) {
  slip.goal.textContent = topic.goal || '';
  slip.goal.hidden = !topic.goal;

  let items = topic.items.filter(shown);
  const { rows, ul } = slip;
  if (Date.now() < holdUntil) {
    const at = new Map([...ul.children].map((row, i) => [row.dataset.id, i]));
    items = items.map((item, i) => [item, at.get(item.id) ?? 100 + i]).sort((a, b) => a[1] - b[1]).map(([item]) => item);
  }

  const before = new Map([...rows].map(([id, row]) => [id, row.getBoundingClientRect().top - ul.getBoundingClientRect().top]));
  const keep = new Set(items.map((i) => i.id));
  for (const [id, row] of rows) if (!keep.has(id)) { row.remove(); rows.delete(id); }
  items.forEach((item, i) => {
    let row = rows.get(item.id);
    if (!row) rows.set(item.id, row = makeRow(item.id));
    fillRow(row, item, force);
    if (ul.children[i] !== row) {
      const focused = row.contains(document.activeElement) ? document.activeElement : null;
      ul.insertBefore(row, ul.children[i] ?? null);
      focused?.focus({ preventScroll: true });
    }
  });
  if (!calm.matches) {
    const top = ul.getBoundingClientRect().top;
    for (const [id, row] of rows) {
      const moved = before.has(id) ? before.get(id) - (row.getBoundingClientRect().top - top) : 0;
      if (Math.abs(moved) > 1) row.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], { duration: 220, easing: 'ease-out' });
    }
  }
  slip.none.hidden = items.length > 0;
  slip.none.textContent = { all: 'Nothing open', me: 'Nothing here is yours', claude: 'Nothing with Claude' }[filter];
}

function makeRow(id) {
  const row = el('li', 'item');
  row.dataset.id = id;
  const box = el('button', 'box');
  const words = el('button', 'words');
  box.type = words.type = 'button';
  words.setAttribute('aria-haspopup', 'dialog');
  words.append(el('span'));
  row.append(box, words);

  let timer;
  let held = false;
  let from;
  const release = () => { clearTimeout(timer); row.classList.remove('held'); };
  row.addEventListener('pointerdown', (event) => {
    held = false;
    if (event.button !== 0) return;
    from = [event.clientX, event.clientY];
    timer = setTimeout(() => { held = true; row.classList.add('held'); openSheet(id, row); }, 450);
  });
  row.addEventListener('pointermove', (event) => {
    if (from && Math.hypot(event.clientX - from[0], event.clientY - from[1]) > 10) release();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(type, release);
  row.addEventListener('contextmenu', (event) => { event.preventDefault(); release(); openSheet(id, row); });
  row.addEventListener('click', (event) => {
    if (held) { held = false; event.preventDefault(); return; }
    if (event.target.closest('.words')) return openSheet(id, row);
    const item = findItem(id);
    if (item) setState(item, item.state === 'done' ? 'open' : 'done');
  });
  return row;
}

function fillRow(row, item, force) {
  const looks = JSON.stringify([item.text, item.state, item.owner, item.ask]);
  if (!force && row.dataset.looks === looks) return;
  row.dataset.looks = looks;
  row.dataset.state = item.state;
  row.dataset.owner = item.owner;
  const [box, words] = row.children;
  box.replaceChildren(mark(item));
  box.setAttribute('aria-label', `${item.state === 'done' ? 'Reopen' : 'Mark done'}: ${item.text}`);
  words.firstChild.textContent = item.text;
  words.setAttribute('aria-label', [
    item.text,
    item.owner === 'me' ? 'yours' : 'Claude’s',
    item.ask && item.state !== 'done' && 'waiting on your answer',
    { doing: 'in progress', done: 'done' }[item.state],
  ].filter(Boolean).join(', '));
}

const findItem = (id) => docket.topics.flatMap((t) => t.items).find((i) => i.id === id);
const topicOf = (id) => docket.topics.find((t) => t.items.some((i) => i.id === id));

function setState(item, state) {
  hold();
  const row = slips.get(topicOf(item.id).name)?.rows.get(item.id);
  if (row) fillRow(row, { ...item, state }); // shown at once; the reply confirms or corrects it
  return change('state', { id: item.id, state }, { open: 'Reopened', doing: 'In progress', done: 'Done' }[state]);
}

// --- writing an item: the mark previews what you are about to add ----------------

const tidy = (text) => text.replace(/\s+/g, ' ').trim();

function showCount(output, text) {
  const n = [...tidy(text)].length;
  output.textContent = n ? `${n} / ${LIMIT}` : '';
  output.classList.toggle('over', n > LIMIT);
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
let sheetId;

function openSheet(id, row) {
  const item = findItem(id);
  if (!item || sheet.open) return;
  sheetId = id;
  sheetText.value = item.text;
  $('#sheet-topic').textContent = topicOf(id).name;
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
    const done = await send('edit', { id: sheetId, text: sheetText.value });
    sheet.close();
    if (done.key) toast('Reworded', done.key);
  } catch (err) {
    $('.problem', sheet).textContent = err.message; // the wording stays put to be shortened
  }
});
$('#sheet-state').addEventListener('click', (event) => {
  const state = event.target.closest('button')?.dataset.state;
  const item = findItem(sheetId);
  if (!state || !item) return;
  sheet.close();
  if (state !== item.state) setState(item, state);
});
$('#sheet-owner').addEventListener('click', (event) => {
  const owner = event.target.closest('button')?.dataset.owner;
  const item = findItem(sheetId);
  if (!owner || !item) return;
  sheet.close();
  if (owner !== item.owner) change('give', { id: item.id, owner }, owner === 'me' ? 'Now yours' : 'Given to Claude');
});
$('#sheet-drop').addEventListener('click', () => {
  sheet.close();
  change('drop', { id: sheetId }, 'Dropped to the archive');
});

// --- new topic -------------------------------------------------------------------

const topicSheet = $('#topic-sheet');
const topicName = $('#topic-name');
const first = compose($('.compose', topicSheet), $('#topic-first'));
$('#new-topic').addEventListener('click', (event) => {
  $('.problem', topicSheet).textContent = '';
  first.refresh();
  topicSheet.showModal();
  place(topicSheet, event.currentTarget);
  topicName.focus();
});
topicName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !tidy($('#topic-first').value)) { event.preventDefault(); $('#topic-first').focus(); }
});
$('#topic-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const done = await send('add', { topic: topicName.value, ...first.value() });
    topicSheet.close();
    topicName.value = '';
    first.clear();
    toast('Topic added', done.key);
  } catch (err) {
    $('.problem', topicSheet).textContent = err.message;
  }
});

for (const dialog of [sheet, topicSheet]) {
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
    for (const slip of slips.values()) slip.composer.refresh();
    render();
  });
}

// --- live updates -------------------------------------------------------------------

let stream;
let offlineTimer;
const offline = $('#offline');
function connect() {
  stream?.close();
  stream = new EventSource('api/events');
  stream.addEventListener('docket', (event) => {
    clearTimeout(offlineTimer);
    offline.textContent = '';
    docket = JSON.parse(event.data);
    render();
  });
  stream.addEventListener('error', () => {
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(() => { offline.textContent = 'Not connected, trying again'; }, 2000);
    if (stream.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  });
}
connect();
// A phone drops the connection while asleep without always saying so.
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });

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
