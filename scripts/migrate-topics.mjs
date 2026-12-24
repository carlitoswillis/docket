#!/usr/bin/env node
// Moves a list from the old one-file model (docket.md with a "# Topic" per
// heading) to one docket per conversation. Each topic becomes a finished docket
// named after it. The old files are then moved to legacy/, unchanged.
//
//   node scripts/migrate-topics.mjs        uses DOCKET_DIR, or data/
//
// Safe to run again: with no old files it does nothing, and after an interrupted
// run it adds only what is missing. Items the old version had already archived
// stay in legacy/archive.md.
import fs from 'node:fs';
import path from 'node:path';
import { withLock } from '../lib/lock.mjs';
import { importDocket, paths } from '../lib/store.mjs';

const { root } = paths();
const OLD = ['docket.md', 'archive.md', 'log.jsonl'];
const readText = (name) => {
  try { return fs.readFileSync(path.join(root, name), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
};

// One entry a topic, with the old ids ("^g3") turned into plain numbers.
function splitTopics(source) {
  const topics = [], stray = [];
  for (const raw of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const title = raw.match(/^#\s+(\S.*?)\s*$/)?.[1];
    let topic = topics.at(-1);
    if (title) {
      const known = topics.findIndex((t) => t.title.toLowerCase() === title.toLowerCase());
      topic = known < 0 ? { title, lines: [], ids: new Set() } : topics.splice(known, 1)[0];
      topics.push(topic);
    } else if (!topic) {
      if (raw.trim()) stray.push(raw);
    } else if (raw.trim()) {
      topic.lines.push(raw.replace(/\s+\^[a-z](\d{1,6})\s*$/, (_, n) => {
        if (topic.ids.has(n)) return '';
        topic.ids.add(n);
        return ` ^${n}`;
      }));
    }
  }
  return { topics, stray };
}

function sessionIds(topics) {
  const used = new Set();
  return topics.map(({ title }) => {
    const slug = title.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
    let id = `topic-${slug}`;
    for (let n = 2; used.has(id); n++) id = `topic-${slug}-${n}`;
    used.add(id);
    return id;
  });
}

// First and last change to each topic, from the old log.
function topicTimes(log) {
  const times = new Map();
  for (const line of log.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry?.topic || !entry.time) continue;
    const key = entry.topic.toLowerCase();
    times.set(key, { startedAt: times.get(key)?.startedAt ?? entry.time, endedAt: entry.time });
  }
  return times;
}

function moveToLegacy(name) {
  const from = path.join(root, name);
  if (!fs.existsSync(from)) return;
  const { name: base, ext } = path.parse(name);
  let to = path.join(root, 'legacy', name);
  for (let n = 2; fs.existsSync(to); n++) to = path.join(root, 'legacy', `${base}-${n}${ext}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  console.log(`moved ${name} to ${path.relative(root, to)}`);
}

if (!OLD.some((name) => fs.existsSync(path.join(root, name)))) {
  console.log('Nothing to migrate.');
} else {
  for (let moved = false; !moved;) {
    const source = readText('docket.md');
    const { topics, stray } = splitTopics(source);
    const ids = sessionIds(topics);
    const times = topicTimes(readText('log.jsonl'));
    const fallback = source && fs.statSync(path.join(root, 'docket.md')).mtime.toISOString();
    for (const [i, { title, lines }] of topics.entries()) {
      const when = times.get(title.toLowerCase()) ?? { startedAt: fallback, endedAt: fallback };
      const count = await importDocket(ids[i], [`# ${title}`, ...lines, ''].join('\n'), when);
      console.log(`${title}: ${count} item${count === 1 ? '' : 's'} into sessions/${ids[i]}.md`);
    }
    for (const line of stray) console.log(`not under any topic, kept only in legacy/: ${line}`);
    // The old version's lock: if it wrote in the meantime, go round again.
    moved = await withLock(path.join(root, '.lock'), () => {
      if (readText('docket.md') !== source) return false;
      OLD.forEach(moveToLegacy);
      return true;
    });
  }
}
