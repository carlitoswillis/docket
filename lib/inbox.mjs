// Turns log entries into what a conversation's Claude has not been told: every
// change somebody else made, each item once, in its final state.

const SHOWN = 10;
const FIELDS = ['text', 'state', 'owner', 'answer'];
const DID = { open: 'reopened', doing: 'started', done: 'done' };

const by = (actor) => (actor === 'hand' ? 'by hand' : `by ${actor}`);

function itemLine({ id, was, is, actor }) {
  if (!was && !is) return null;
  if (!was) {
    const notes = [is.owner === 'me' && (is.ask && !is.answer ? 'question for @me' : 'for @me'), is.state !== 'open' && DID[is.state]];
    const tail = notes.filter(Boolean).join(', ');
    const reply = is.answer ? `, ${is.ask ? 'answer' : 'comment'}: ${is.answer}` : '';
    return `${id} added ${by(actor)}: "${is.text}"${tail && ` (${tail})`}${reply}`;
  }
  if (!is) return `${id} dropped ${by(actor)}: "${was.text}"`;
  const said = is.answer && is.answer !== was.answer;
  const notes = [
    is.text !== was.text && `reworded from "${was.text}"`,
    was.answer && !is.answer && `${is.ask ? 'answer' : 'comment'} taken back`,
    is.state !== was.state && DID[is.state],
    // Answering a question always comes with a change of owner.
    is.owner !== was.owner && (!is.ask || Boolean(is.answer) === Boolean(was.answer)) && `now @${is.owner}`,
  ].filter(Boolean).join(', ');
  const tail = notes && ` (${notes})`;
  if (said && is.ask) return `answer to ${id} "${is.text}": ${is.answer}${tail}`;
  if (said) return `comment on ${id} "${is.text}" ${by(actor)}: ${is.answer}${tail}`;
  return notes ? `${id} "${is.text}" ${by(actor)}: ${notes}` : null;
}

function headLine({ key, was, is, actor }) {
  if (was === is) return null;
  return is ? `${key} set ${by(actor)}: "${is}"` : `${key} cleared ${by(actor)}`;
}

export function inboxLines(entries) {
  // `was` is what Claude knows: the state before all this, plus its own changes.
  const seen = new Map();
  for (const { actor, before, after } of entries) {
    const mine = actor === 'claude';
    const id = (after ?? before)?.id;
    if (id) {
      const old = before && { answer: null, ...before };
      const next = after && { answer: null, ...after };
      const entry = seen.get(id) ?? { id, was: old };
      seen.set(id, entry);
      entry.is = next;
      if (!mine) entry.actor = actor;
      else if (!next || !entry.was) entry.was = next;
      else for (const key of FIELDS) if (!old || old[key] !== next[key]) entry.was = { ...entry.was, [key]: next[key] };
      continue;
    }
    for (const key of ['title', 'goal']) {
      if (!after || !(key in after)) continue;
      const entry = seen.get(key) ?? { key, was: before[key] };
      seen.set(key, entry);
      entry.is = after[key];
      if (mine) entry.was = entry.is;
      else entry.actor = actor;
    }
  }
  const lines = [...seen.values()].map((entry) => (entry.key ? headLine(entry) : itemLine(entry))).filter(Boolean);
  // Answers first, they are what a conversation waits for; then comments.
  const rank = (line) => ['answer to', 'comment on'].findIndex((start) => line.startsWith(start)) >>> 0;
  lines.sort((a, b) => rank(a) - rank(b));
  const shown = lines.slice(0, SHOWN);
  if (lines.length > SHOWN) shown.push(`and ${lines.length - SHOWN} more; run docket`);
  return shown.map((line) => `Docket: ${line}`);
}
