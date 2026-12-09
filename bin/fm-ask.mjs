// fm-ask.mjs - the captain ask records behind the firstmate dashboard.
//
// bin/fm-ask.sh is the command-line entry and owns the usage text; this module
// owns the record format and every mutation, and bin/fm-dashboard.mjs imports
// it so the page and the command line can never disagree about a record.
//
// THE CONTRACT (schema fm-ask.v1). One JSON file per ask at
// state/asks/<id>.json, written by temp file plus rename so a reader never sees
// a half-written record. A reader may rely on exactly these fields:
//   schema       "fm-ask.v1"
//   id           "Q<n>", stable and never reused
//   n            the number in id
//   key          short slug naming the question in answer text
//   kind         "question", "command" (the captain runs something) or "wait"
//                (waiting on someone else; never asks the captain anything)
//   title        one line
//   links[]      {label, url}; url is http(s) only
//   chips[]      short state facts ("approved", "checks green")
//   since        one line: what changed since the captain last saw it, or null
//   context      plain text, may span lines; lines starting "- " are bullets
//   options[]    {label, detail, recommended, who}; detail says what happens and
//                who is "firstmate", "captain", "nobody" or null (not said)
//   command      the exact command for a "command" ask, or null
//   waiting_on   who a "wait" is waiting on, or null
//   next         one line: what happens once the wait clears, or null
//   checked_at   ISO time firstmate last re-read the live state, or null
//   task         the captain-held backlog task an answer resolves, or null
//   task_home    the home owning that task, or null for this home
//   release      true when answering lifts the hold instead of closing it
//   status       "open", "sleeping", "answered" or "closed"
//   until        ISO time a sleeping ask wakes, or null
//   created_at, updated_at, closed_at   ISO times (closed_at null until closed)
//   revision     increases on every change
//   answer       null, or {via, action, choice, note, until, at, request_id,
//                note_id, delivery}; via is "dashboard" or "chat"
//   outcome      one line set when firstmate closes the ask, or null
// Additive fields may appear; a reader must ignore what it does not know.
//
// Status moves open -> answered -> closed, or open -> sleeping -> open, or
// straight to closed when firstmate withdraws an ask. `reopen` returns any ask
// to open with a new revision so a changed question is asked again.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA = 'fm-ask.v1';
const KINDS = new Set(['question', 'command', 'wait']);
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 30000;

export function homeDirs(env = process.env) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const home = env.FM_HOME || env.FM_ROOT_OVERRIDE || root;
  const state = env.FM_STATE_OVERRIDE || path.join(home, 'state');
  return {
    root,
    home,
    state,
    config: env.FM_CONFIG_OVERRIDE || path.join(home, 'config'),
    asks: path.join(state, 'asks'),
  };
}

export class AskError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// One mkdir lock serialises id allocation and every record mutation. A lock
// older than LOCK_STALE_MS belongs to a dead writer and is taken over.
export function withLock(asksDir, fn) {
  fs.mkdirSync(asksDir, { recursive: true });
  const lock = path.join(asksDir, '.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > LOCK_STALE_MS) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new AskError(`ask records are locked (${lock}); retry shortly`);
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function validId(id) {
  return /^Q[1-9][0-9]{0,8}$/.test(id || '');
}

function recordPath(asksDir, id) {
  if (!validId(id)) throw new AskError(`invalid ask id: ${id} (expected Q<n>)`);
  return path.join(asksDir, `${id}.json`);
}

export function readAsk(asksDir, id) {
  const file = recordPath(asksDir, id);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new AskError(`no such ask: ${id}`);
    throw err;
  }
  const rec = JSON.parse(text);
  if (rec.schema !== SCHEMA) throw new AskError(`${file} is not an ${SCHEMA} record`);
  return rec;
}

// Every readable record, oldest id first. A file that fails to parse is
// skipped rather than taking the whole list down.
export function listAsks(asksDir) {
  let names = [];
  try {
    names = fs.readdirSync(asksDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    const m = /^(Q[1-9][0-9]*)\.json$/.exec(name);
    if (!m) continue;
    try {
      out.push(readAsk(asksDir, m[1]));
    } catch {
      // unreadable or foreign file: ignore
    }
  }
  return out.sort((a, b) => a.n - b.n);
}

function readNextFloor(asksDir) {
  try {
    const n = Number.parseInt(fs.readFileSync(path.join(asksDir, '.next-id'), 'utf8').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

function nextNumber(asksDir) {
  let n = readNextFloor(asksDir);
  for (const rec of listAsks(asksDir)) if (rec.n >= n) n = rec.n + 1;
  return n;
}

export function raiseNextId(asksDir, floor) {
  if (!Number.isInteger(floor) || floor < 1) throw new AskError('next-id needs a positive whole number');
  return withLock(asksDir, () => {
    const n = Math.max(floor, nextNumber(asksDir));
    fs.writeFileSync(path.join(asksDir, '.next-id'), `${n}\n`);
    return n;
  });
}

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'ask';
}

function oneLine(value, field) {
  const s = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!s) throw new AskError(`${field} must not be empty`);
  return s;
}

function cleanLink(link) {
  const url = String(link.url || '').trim();
  if (!/^https?:\/\/\S+$/.test(url)) throw new AskError(`links must be http(s) URLs: ${url}`);
  return { label: link.label ? oneLine(link.label, 'link label') : url.replace(/^https?:\/\//, ''), url };
}

const WHO = new Set(['firstmate', 'captain', 'nobody']);

function cleanWho(value) {
  if (value === undefined || value === null) return null;
  if (!WHO.has(value)) throw new AskError(`who must be firstmate, captain or nobody: ${value}`);
  return value;
}

function isoTime(value, now) {
  const s = String(value).trim();
  if (s === 'now') return now.toISOString();
  const d = new Date(s);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s) || Number.isNaN(d.getTime())) {
    throw new AskError(`checked-at must be an ISO time or "now": ${s}`);
  }
  return d.toISOString();
}

// Applies the fields a caller supplied onto a record; absent fields are kept.
function applyFields(rec, f, now = new Date()) {
  if (f.title !== undefined) rec.title = oneLine(f.title, 'title');
  if (f.key !== undefined) rec.key = slug(f.key);
  if (f.kind !== undefined) {
    if (!KINDS.has(f.kind)) throw new AskError(`kind must be question, command or wait: ${f.kind}`);
    rec.kind = f.kind;
  }
  if (f.links !== undefined) rec.links = f.links.map(cleanLink);
  if (f.chips !== undefined) rec.chips = f.chips.map((c) => oneLine(c, 'chip'));
  if (f.since !== undefined) rec.since = f.since === null ? null : oneLine(f.since, 'since');
  if (f.context !== undefined) rec.context = f.context === null ? null : String(f.context).replace(/\r/g, '').trim() || null;
  if (f.options !== undefined) {
    rec.options = f.options.map((o) => ({
      label: oneLine(o.label, 'option label'),
      detail: o.detail ? oneLine(o.detail, 'option detail') : null,
      who: cleanWho(o.who),
      recommended: false,
    }));
  }
  if (f.recommend !== undefined) {
    const i = Number(f.recommend);
    if (!Number.isInteger(i) || i < 1 || i > rec.options.length) {
      throw new AskError(`--recommend must name an option between 1 and ${rec.options.length}`);
    }
    rec.options.forEach((o, idx) => { o.recommended = idx === i - 1; });
  }
  if (f.command !== undefined) rec.command = f.command === null ? null : String(f.command).trim() || null;
  if (f.waiting_on !== undefined) rec.waiting_on = f.waiting_on === null ? null : oneLine(f.waiting_on, 'waiting on');
  if (f.next !== undefined) rec.next = f.next === null || f.next === '' ? null : oneLine(f.next, 'next');
  if (f.checked_at !== undefined) rec.checked_at = f.checked_at === null || f.checked_at === '' ? null : isoTime(f.checked_at, now);
  if (f.task !== undefined) rec.task = f.task === null ? null : oneLine(f.task, 'task');
  if (f.task_home !== undefined) rec.task_home = f.task_home === null ? null : path.resolve(f.task_home);
  if (f.release !== undefined) rec.release = Boolean(f.release);
  if (rec.kind === 'wait' && !rec.waiting_on) throw new AskError('a wait needs --waiting-on <who>');
  if (rec.kind === 'command' && !rec.command) throw new AskError('a command ask needs --command <cmd>');
  if (rec.release && !rec.task) throw new AskError('--release needs --task <task-id>');
  return rec;
}

export function addAsk(asksDir, fields, now = new Date()) {
  if (fields.title === undefined) throw new AskError('add needs --title');
  return withLock(asksDir, () => {
    const n = nextNumber(asksDir);
    const at = now.toISOString();
    const rec = applyFields({
      schema: SCHEMA,
      id: `Q${n}`,
      n,
      key: slug(fields.key ?? fields.title),
      kind: 'question',
      title: '',
      links: [],
      chips: [],
      since: null,
      context: null,
      options: [],
      command: null,
      waiting_on: null,
      next: null,
      checked_at: null,
      task: null,
      task_home: null,
      release: false,
      status: 'open',
      until: null,
      created_at: at,
      updated_at: at,
      closed_at: null,
      revision: 1,
      answer: null,
      outcome: null,
    }, { ...fields, key: undefined }, now);
    writeJsonAtomic(recordPath(asksDir, rec.id), rec);
    fs.writeFileSync(path.join(asksDir, '.next-id'), `${n + 1}\n`);
    return rec;
  });
}

// Read-modify-write of one record under the lock. `change` returns the new
// record (or throws); the revision and updated_at stamps are applied here.
export function mutateAsk(asksDir, id, change, now = new Date()) {
  return withLock(asksDir, () => {
    const rec = readAsk(asksDir, id);
    const next = change(structuredClone(rec));
    next.revision = rec.revision + 1;
    next.updated_at = now.toISOString();
    writeJsonAtomic(recordPath(asksDir, id), next);
    return next;
  });
}

export function updateAsk(asksDir, id, fields, now = new Date()) {
  return mutateAsk(asksDir, id, (rec) => applyFields(rec, fields, now), now);
}

export function reopenAsk(asksDir, id, now) {
  return mutateAsk(asksDir, id, (rec) => {
    rec.status = 'open';
    rec.until = null;
    rec.answer = null;
    rec.outcome = null;
    rec.closed_at = null;
    return rec;
  }, now);
}

export function recordAnswer(rec, answer, now = new Date()) {
  if (rec.kind === 'wait') throw new AskError(`${rec.id} is a wait on ${rec.waiting_on}; there is nothing to answer`);
  if (rec.status === 'closed') throw new AskError(`${rec.id} is already closed`);
  rec.answer = { at: now.toISOString(), ...answer };
  if (answer.action === 'later') {
    rec.status = 'sleeping';
    rec.until = answer.until;
  } else {
    rec.status = 'answered';
    rec.until = null;
  }
  return rec;
}

export function answerFromChat(asksDir, id, { text, choice }, now = new Date()) {
  return mutateAsk(asksDir, id, (rec) => recordAnswer(rec, {
    via: 'chat',
    action: 'answer',
    choice: choice ? oneLine(choice, 'choice') : null,
    note: text ? String(text).trim() : null,
    until: null,
    request_id: null,
    note_id: null,
    delivery: 'chat',
  }, now), now);
}

export function laterAsk(asksDir, id, until, now = new Date()) {
  return mutateAsk(asksDir, id, (rec) => {
    if (rec.status === 'closed') throw new AskError(`${id} is already closed`);
    rec.status = 'sleeping';
    rec.until = until;
    return rec;
  }, now);
}

export function closeAsk(asksDir, id, outcome, now = new Date()) {
  return mutateAsk(asksDir, id, (rec) => {
    rec.status = 'closed';
    rec.outcome = outcome ? oneLine(outcome, 'outcome') : null;
    rec.closed_at = now.toISOString();
    rec.until = null;
    return rec;
  }, now);
}

// Parses a "later" time. Accepts HH:MM (today, or tomorrow once that time has
// passed), +<n>m / +<n>h, YYYY-MM-DD (09:00 local that day), and any ISO time.
export function parseUntil(text, now = new Date()) {
  const s = String(text || '').trim();
  let m = /^\+(\d{1,4})([mh])$/.exec(s);
  if (m) return new Date(now.getTime() + Number(m[1]) * (m[2] === 'h' ? 3600000 : 60000)).toISOString();
  m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d <= now) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 9, 0, 0, 0).toISOString();
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  throw new AskError(`cannot read the time "${s}" (use HH:MM, +30m, +2h, YYYY-MM-DD or an ISO time)`);
}

// ---------------------------------------------------------------- CLI ----

const USAGE = `usage: fm-ask.sh <command> [args]   (see bin/fm-ask.sh for the full text)`;

function parseFieldArgs(args) {
  const f = {};
  const flags = { json: false };
  let lastOption = null;
  const take = (i, name) => {
    if (i + 1 >= args.length) throw new AskError(`${name} needs a value`);
    return args[i + 1];
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    switch (a) {
      case '--title': f.title = take(i, a); i += 1; break;
      case '--key': f.key = take(i, a); i += 1; break;
      case '--kind': f.kind = take(i, a); i += 1; break;
      case '--link': {
        const v = take(i, a); i += 1;
        const eq = v.indexOf('=');
        const link = eq > 0 && /^https?:/.test(v.slice(eq + 1)) ? { label: v.slice(0, eq), url: v.slice(eq + 1) } : { url: v };
        (f.links ??= []).push(link);
        break;
      }
      case '--no-links': f.links = []; break;
      case '--chip': (f.chips ??= []).push(take(i, a)); i += 1; break;
      case '--no-chips': f.chips = []; break;
      case '--since': f.since = take(i, a); i += 1; break;
      case '--context': f.context = take(i, a); i += 1; break;
      case '--context-file': {
        const p = take(i, a); i += 1;
        f.context = fs.readFileSync(p === '-' ? 0 : p, 'utf8');
        break;
      }
      case '--option':
        lastOption = { label: take(i, a), detail: null, who: null };
        (f.options ??= []).push(lastOption);
        i += 1;
        break;
      case '--detail':
        if (!lastOption) throw new AskError('--detail must follow the --option it explains');
        lastOption.detail = take(i, a); i += 1;
        break;
      case '--who':
        if (!lastOption) throw new AskError('--who must follow the --option it describes');
        lastOption.who = take(i, a); i += 1;
        break;
      case '--no-options': f.options = []; break;
      case '--recommend': f.recommend = take(i, a); i += 1; break;
      case '--command': f.command = take(i, a); i += 1; break;
      case '--waiting-on': f.waiting_on = take(i, a); i += 1; break;
      case '--next': f.next = take(i, a); i += 1; break;
      case '--checked-at': f.checked_at = take(i, a); i += 1; break;
      case '--task': f.task = take(i, a); i += 1; break;
      case '--task-home': f.task_home = take(i, a); i += 1; break;
      case '--release': f.release = true; break;
      case '--json': flags.json = true; break;
      default: throw new AskError(`unknown argument: ${a}\n${USAGE}`);
    }
  }
  return { f, flags };
}

function emit(rec, json) {
  process.stdout.write(json ? `${JSON.stringify(rec)}\n` : `${rec.id}\n`);
}

function describe(rec) {
  let state = rec.status;
  if (rec.status === 'sleeping') state = `sleeping until ${rec.until}`;
  if (rec.status === 'answered' && rec.answer) state = `answered via ${rec.answer.via}`;
  return `${rec.id}\t${rec.kind}\t${state}\t${rec.title}`;
}

export function main(argv, env = process.env) {
  const { asks } = homeDirs(env);
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'add': {
      const { f, flags } = parseFieldArgs(rest);
      emit(addAsk(asks, f), flags.json);
      return 0;
    }
    case 'update': {
      const [id, ...more] = rest;
      const { f, flags } = parseFieldArgs(more);
      emit(updateAsk(asks, id, f), flags.json);
      return 0;
    }
    case 'reopen': {
      const [id, ...more] = rest;
      const { f, flags } = parseFieldArgs(more);
      reopenAsk(asks, id);
      emit(Object.keys(f).length ? updateAsk(asks, id, f) : readAsk(asks, id), flags.json);
      return 0;
    }
    case 'answer': {
      const [id, ...more] = rest;
      let text = null;
      let choice = null;
      let via = null;
      let json = false;
      for (let i = 0; i < more.length; i += 1) {
        if (more[i] === '--text' && i + 1 < more.length) { text = more[i + 1]; i += 1; }
        else if (more[i] === '--choice' && i + 1 < more.length) { choice = more[i + 1]; i += 1; }
        else if (more[i] === '--via' && i + 1 < more.length) { via = more[i + 1]; i += 1; }
        else if (more[i] === '--json') json = true;
        else throw new AskError(`unknown argument: ${more[i]}`);
      }
      if (via !== 'chat') throw new AskError('answer records a chat answer: pass --via chat (the dashboard records its own)');
      if (!text && !choice) throw new AskError('answer needs --text and/or --choice');
      emit(answerFromChat(asks, id, { text, choice }), json);
      return 0;
    }
    case 'later': {
      const [id, flag, when, ...more] = rest;
      if (flag !== '--until' || !when) throw new AskError('usage: fm-ask.sh later <id> --until <time>');
      emit(laterAsk(asks, id, parseUntil(when)), more.includes('--json'));
      return 0;
    }
    case 'close': {
      const [id, ...more] = rest;
      let outcome = null;
      let json = false;
      for (let i = 0; i < more.length; i += 1) {
        if (more[i] === '--outcome' && i + 1 < more.length) { outcome = more[i + 1]; i += 1; }
        else if (more[i] === '--json') json = true;
        else throw new AskError(`unknown argument: ${more[i]}`);
      }
      emit(closeAsk(asks, id, outcome), json);
      return 0;
    }
    case 'show': {
      process.stdout.write(`${JSON.stringify(readAsk(asks, rest[0]), null, 2)}\n`);
      return 0;
    }
    case 'list': {
      let json = false;
      let all = false;
      for (const a of rest) {
        if (a === '--json') json = true;
        else if (a === '--all') all = true;
        else throw new AskError(`unknown argument: ${a}`);
      }
      const recs = listAsks(asks).filter((r) => all || r.status !== 'closed');
      if (json) process.stdout.write(`${JSON.stringify(recs)}\n`);
      else for (const r of recs) process.stdout.write(`${describe(r)}\n`);
      return 0;
    }
    case 'next-id': {
      const n = Number(rest[0]);
      process.stdout.write(`Q${raiseNextId(asks, n)}\n`);
      return 0;
    }
    case undefined:
    case '-h':
    case '--help':
      process.stdout.write(`${USAGE}\n`);
      return cmd ? 0 : 2;
    default:
      throw new AskError(`unknown command: ${cmd}\n${USAGE}`, 2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`fm-ask: ${err instanceof AskError ? err.message : err.stack || err}\n`);
    process.exitCode = err instanceof AskError ? err.code : 1;
  }
}
