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
//   kind         "question" (a quick call work is blocked on), "command" (the
//                captain runs something in a terminal), "action" (the captain does
//                something in a browser or app, such as clicking Retry in Buildkite),
//                "review" (a review someone else asked
//                the captain for), "signoff" (finished work held for the
//                captain's go or no-go) or "wait" (waiting on someone else; never
//                asks the captain anything). Each kind shows in exactly one page
//                section: KIND_SECTION in bin/fm-dashboard-ui/order.cjs owns that
//                map, and `fm-ask.sh kinds` prints it. A record without a kind
//                reads as a question.
//   title        one line
//   links[]      {label, url}; url is http(s) only
//   chips[]      short state facts ("approved", "checks green")
//   since        one line: what changed since the captain last saw it, or null
//   context      plain text, may span lines; lines starting "- " are bullets
//   options[]    {label, detail, recommended, who}; detail says what happens and
//                who is "firstmate", "captain", "nobody" or null (not said)
//   multi        question only: true when the captain may pick several options
//                (--multi, needs two or more); the answer then carries choices[]
//   command      the exact shell command for a "command" ask, or null; a prose or
//                UI instruction here is refused at filing time (looksRunnable), and
//                so is a placeholder or an unqualified pulumi stack (lintCommand)
//   expect       command only: what the output must show, displayed with the command
//   place        action only: where the captain does it ("Buildkite", "GitHub")
//   steps[]      action only: the numbered steps, one line each; links[0] is the
//                card's "open" button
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
//   answer       null, or {via, action, choice, choices, note, until, at, request_id,
//                note_id, delivery}; via is "dashboard" or "chat"; choices is the
//                array of picked labels on a multi question (choice joins them)
//   outcome      one line set when firstmate closes the ask, or null
//   requested_by review only: who asked the captain for the review
//   requested_at review only: ISO time they asked (defaults to created_at)
//   urgent       review or signoff only: one line saying who is chasing or why
//                it is urgent, or null; urgent items sort first in their group
//   subject      signoff only: "pr" (a draft PR or stack), "prready" (a ready PR
//                waiting on the captain's merge word), "plan", "design", "branch"
//                or "other"; it picks the default action words
//   items[]      signoff only: what is signed off, in order. Each is {key, label,
//                url, path, branch, repo, number, commits, head, answer}; url is http(s) only and
//                answer is null or {verb, note, at, note_id}; requests is
//                absent or {fix|comments: {id, at, note_id, n}}, the dashboard's latest ask of
//                firstmate for that row (n counts the presses that filed a note). A plan or branch is
//                one item; a PR stack is one item per PR in merge order. Live facts
//                (checks, comments) are never stored here: a source overlays them on
//                the snapshot as items[].live
//   source       signoff or question: "firstmate" (filed by firstmate), "github-drafts"
//                (the dashboard's draft-PR source) or "github-mergeable"
//                (bin/fm-pr-mergeable.sh, which files merge questions)
//   source_ref   signoff or question: the id a source finds its own record again by, or null
// A question's options may carry a verb too; when any does and the ask has
// release, only the go option lifts the held task and every other answer closes it.
// A review carries items[] and verb-marked options[] the same way (default actions
// Done, Not yet, Not mine), so a page press answers it like a sign-off.
// A signoff ask's options[] are its four actions and carry a `verb` of go, hold,
// changes or drop; go may also carry label_all and label_rest (with {n}), detail_all
// and tick for a stack. Pressing one answers the named item, or every item without
// an answer; the ask is `answered` once every item has one, or `sleeping` with no
// wake time (on hold) when every answer was hold.
// Additive fields may appear; a reader must ignore what it does not know.
//
// Status moves open -> answered -> closed, or open -> sleeping -> open, or
// straight to closed when firstmate withdraws an ask. `reopen` returns any ask
// to open with a new revision so a changed question is asked again.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const FmOrder = createRequire(import.meta.url)('./fm-dashboard-ui/order.cjs');

export const SCHEMA = 'fm-ask.v1';
export const { KIND_SECTION, SECTIONS, looksRunnable } = FmOrder;
const KINDS = new Set(Object.keys(KIND_SECTION));
const KIND_LIST = Object.keys(KIND_SECTION).join(', ');
const ITEMIZED = new Set(['review', 'signoff']);
export const isItemized = (rec) => ITEMIZED.has(rec && rec.kind);
const SUBJECTS = new Set(['pr', 'prready', 'plan', 'design', 'branch', 'other']);
const SOURCES = new Set(['firstmate', 'github-drafts', 'github-mergeable']);
// Sources that file their own sign-offs from GitHub: a closed record of theirs covers an item only once answered.
export const GITHUB_SOURCES = new Set(['github-drafts', 'github-mergeable']);
const VERBS = new Set(['go', 'hold', 'changes', 'drop']);

// The four sign-off actions per subject: what each button says and what happens
// next. Firstmate may write its own options instead; these fill in when it does not.
const act = (verb, label, detail, who, extra = {}) => ({ verb, label, detail, who, ...extra });
const CHANGES = act('changes', 'Needs changes…', 'Your note goes back to the worker; it returns here when fixed.', 'firstmate');
const PR_DROP = act('drop', 'Not needed…', 'Firstmate closes the PR on GitHub, after you confirm.', 'firstmate');
const ITEM_DROP = act('drop', 'Not needed…', 'Firstmate closes the backlog item, after you confirm.', 'firstmate');
export const SIGNOFF_ACTIONS = {
  pr: [
    act('go', 'Make it live', 'Firstmate takes it out of draft. You are still asked before it merges.', 'firstmate', {
      label_all: 'Make all {n} live',
      label_rest: 'Make the other {n} live',
      detail_all: 'Firstmate takes them out of draft in merge order. You are still asked before each merges.',
      tick: 'Make live',
    }),
    act('hold', 'Looks good, keep in draft', 'Signed off. Nothing changes on GitHub until you say go.', 'nobody'),
    CHANGES,
    PR_DROP,
  ],
  prready: [
    act('go', 'Merge it', 'Firstmate merges it now.', 'firstmate'),
    act('hold', 'Looks good, not yet', 'Signed off. Stays open; nothing merges until you say go.', 'nobody'),
    CHANGES,
    PR_DROP,
  ],
  plan: [
    act('go', 'Approve: build it', 'Firstmate starts a worker on it. What it builds comes back here.', 'firstmate'),
    act('hold', 'Approve, not yet', 'Signed off. Waits in your backlog; start it from there any time.', 'nobody'),
    act('changes', 'Needs changes…', 'Firstmate revises the plan and brings it back here.', 'firstmate'),
    ITEM_DROP,
  ],
  design: [
    act('go', 'Go with this design', 'Firstmate starts building it. What it builds comes back here.', 'firstmate'),
    act('hold', 'Like it, not yet', 'Signed off. Stays in your backlog until you start it.', 'nobody'),
    act('changes', 'Another round…', 'Your note goes to the designer worker for one more round.', 'firstmate'),
    ITEM_DROP,
  ],
  branch: [
    act('go', 'Land it on main', 'Firstmate fast-forwards your local main to this branch. Nothing is pushed.', 'firstmate'),
    act('hold', 'Looks good, hold', 'Signed off. The branch waits until you say go.', 'nobody'),
    CHANGES,
    act('drop', 'Throw it away…', 'Firstmate deletes the branch, after you confirm.', 'firstmate'),
  ],
  other: [
    act('go', 'Go ahead', 'Firstmate goes ahead with it.', 'firstmate'),
    act('hold', 'Looks good, not yet', 'Signed off. Nothing happens until you say go.', 'nobody'),
    CHANGES,
    ITEM_DROP,
  ],
};
// A ready local branch is a question the captain can act on now: landing it comes first.
export const LAND_OPTIONS = [
  act('go', 'Land it on main', 'Firstmate fast-forwards your local main to this branch. Nothing is pushed.', 'firstmate'),
  act('changes', 'Needs changes', 'Your note goes to Firstmate. Nothing lands; it asks again when the fix is ready.', 'firstmate'),
];

// The fields of `add --ready-branch <branch>`: that question, titled for the branch.
export function readyBranchFields(f) {
  const { ready_branch: branch, ...rest } = f;
  if (rest.kind && rest.kind !== 'question') throw new AskError('--ready-branch files a question; leave out --kind');
  if (rest.options) throw new AskError('--ready-branch sets its own options; leave out --option');
  if (!rest.title) throw new AskError('--ready-branch needs --title');
  return {
    ...rest,
    kind: 'question',
    title: `Land ${branch} on main: ${rest.title}`,
    key: rest.key ?? `land-${branch}`,
    source_ref: rest.source_ref ?? branch,
    options: LAND_OPTIONS,
  };
}

// Rewrites each open branch sign-off with no answered item into that question, in place, so its
// id and held task stay; a held or answered one is left as it is. Returns the ids it moved.
export function migrateBranchSignoffs(asksDir, now = new Date()) {
  const moved = [];
  for (const r of listAsks(asksDir)) {
    const items = r.items || [];
    if (r.kind !== 'signoff' || r.subject !== 'branch' || r.status !== 'open' || !items.length || items.some((it) => it.answer)) continue;
    mutateAsk(asksDir, r.id, (cur) => {
      const names = cur.items.map((it) => it.branch || it.label);
      const named = cur.items.filter((it) => it.branch && it.label !== it.branch).map((it) => `- ${it.label}: ${it.branch}`);
      const links = cur.items.filter((it) => it.url).map((it) => ({ label: it.label, url: it.url }));
      delete cur.subject;
      delete cur.items;
      delete cur.urgent;
      return applyFields(cur, {
        kind: 'question',
        title: `Land ${names.join(', ')} on main: ${cur.title}`,
        context: [cur.context, ...named].filter(Boolean).join('\n') || null,
        ...(links.length ? { links: [...(cur.links || []), ...links] } : {}),
        source_ref: names.join(', '),
        options: LAND_OPTIONS,
      }, now, { reclassify: true });
    }, now);
    moved.push(r.id);
  }
  return moved;
}

// A review's three actions. "Not yet" parks it (no wake time); the page can put it back.
export const REVIEW_ACTIONS = [
  act('go', 'Done', 'You posted the review; Firstmate updates the ticket and takes it off your list.', 'captain'),
  act('hold', 'Not yet', 'Parked on your list; nothing is sent to anyone.', 'nobody'),
  act('drop', 'Not mine', 'Firstmate takes it off your list, after you confirm.', 'firstmate'),
];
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

const DESIGN_IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i;

// The data/ folders the dashboard serves under /files/: this home's and each local secondmate's.
export function servedDataRoots(env = process.env) {
  const { home } = homeDirs(env);
  const roots = [path.join(home, 'data')];
  try {
    for (const line of fs.readFileSync(path.join(home, 'data', 'secondmates.md'), 'utf8').split('\n')) {
      const m = line.match(/^- \S+.*\(home:\s*([^;)]*);\s*scope:/);
      if (m && m[1].trim()) roots.push(path.join(m[1].trim(), 'data'));
    }
  } catch {
    // no secondmates registered
  }
  const out = new Set();
  for (const r of roots) {
    out.add(path.resolve(r));
    try { out.add(fs.realpathSync(r)); } catch { /* a home without a data folder serves nothing */ }
  }
  return [...out];
}

// A design sign-off must show every design: 2 or more items, each a link or an image the
// dashboard serves, and never a markdown file.
function checkDesignItems(items, roots) {
  if (items.length < 2) throw new AskError('a design sign-off lists at least 2 designs to choose between: add one --item per design');
  for (const it of items) {
    const where = `design "${it.label}"`;
    if (/\.md$/i.test(it.url || '') || /\.md$/i.test(it.path || '')) {
      throw new AskError(`${where} links a markdown file; the captain cannot view it: link an http(s) page or an image under a data folder`);
    }
    if (it.url) continue;
    if (!it.path) throw new AskError(`${where} has no --item-url (http or https) and no --item-path image, so the captain cannot see it`);
    if (!DESIGN_IMAGE.test(it.path)) throw new AskError(`${where} has a path that is not an image (png, jpg, gif, webp, svg): give it an --item-url or an image path`);
    const abs = path.resolve(it.path);
    const real = (() => { try { return fs.realpathSync(abs); } catch { return abs; } })();
    const served = (p) => roots.some((r) => { const rel = path.relative(r, p); return rel !== '' && !path.isAbsolute(rel) && !rel.split(path.sep).some((x) => x.startsWith('.')); });
    if (!served(abs) && !served(real)) throw new AskError(`${where} has an image path outside a data folder the dashboard serves: ${it.path}`);
  }
}

const itemSlug = (text) => String(text).replace(/[^A-Za-z0-9._#/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

function cleanItem(it, i) {
  const label = oneLine(it.label, 'item label');
  const out = {
    key: it.key ? itemSlug(it.key) : itemSlug(it.repo && it.number ? `${it.repo}#${it.number}` : label) || `item-${i + 1}`,
    label,
    url: null,
    path: null,
    branch: null,
    repo: null,
    number: null,
    commits: null,
    head: null,
    answer: null,
  };
  if (it.url) {
    const url = String(it.url).trim();
    if (!/^https?:\/\/\S+$/.test(url)) throw new AskError(`item urls must be http(s) URLs: ${url}`);
    out.url = url;
  }
  if (it.path) {
    const file = String(it.path).trim();
    if (!file.startsWith('/')) throw new AskError(`an item path must be absolute: ${file}`);
    out.path = file;
  }
  if (it.branch) out.branch = oneLine(it.branch, 'item branch');
  if (it.repo) out.repo = oneLine(it.repo, 'item repo');
  if (it.number !== undefined && it.number !== null && it.number !== '') {
    const n = Number(it.number);
    if (!Number.isInteger(n) || n < 1) throw new AskError(`an item number must be a positive whole number: ${it.number}`);
    out.number = n;
  }
  if (it.commits !== undefined && it.commits !== null && it.commits !== '') {
    const n = Number(it.commits);
    if (!Number.isInteger(n) || n < 0) throw new AskError(`an item commits count must be a whole number: ${it.commits}`);
    out.commits = n;
  }
  if (it.head) out.head = oneLine(it.head, 'item head');
  if (it.answer) out.answer = it.answer;
  if (it.requests) out.requests = it.requests;
  return out;
}

function isoTime(value, now, field = 'checked-at') {
  const s = String(value).trim();
  if (s === 'now') return now.toISOString();
  const d = new Date(s);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s) || Number.isNaN(d.getTime())) {
    throw new AskError(`${field} must be an ISO time or "now": ${s}`);
  }
  return d.toISOString();
}

// An action ask's default answers when firstmate writes none.
const ACTION_OPTIONS = [
  { label: 'Done', detail: 'Firstmate carries on from here.', who: 'firstmate' },
  { label: 'Could not do it', detail: 'Say what went wrong in the note; Firstmate looks again.', who: 'firstmate' },
];

// Misfiling guards. A review someone asked of the captain reads as one of these.
const REVIEW_TITLE_RE = /^\s*(re-?review|review)\s/i;
const REVIEWED_OPTION_RE = /^\s*(re-?)?reviewed\b/i;
// A "wait" on the captain is the captain's own move, never a wait.
const CAPTAIN_RE = /^\s*(you|me|myself|the captain|captain)\b/i;
// Which kinds a field belongs to; giving it for any other kind is refused.
const FIELD_KINDS = {
  waiting_on: [['wait'], '--waiting-on'],
  command: [['command'], '--command'],
  expect: [['command'], '--expect'],
  place: [['action'], '--place'],
  steps: [['action'], '--step'],
  requested_by: [['review'], '--requested-by'],
  requested_at: [['review'], '--requested-at'],
  subject: [['signoff'], '--subject'],
  multi: [['question'], '--multi'],
  source: [['signoff', 'question'], '--source'],
  urgent: [['review', 'signoff'], '--urgent'],
  items: [['review', 'signoff'], '--item'],
};
const USE_REVIEW = 'a review someone asked of the captain is --kind review --requested-by <who>';

// Refuses a command the captain cannot paste and run as written: a <placeholder>
// they would have to fill in, or a pulumi stack that is not fully qualified.
const PLACEHOLDER_RE = /<[A-Za-z0-9][^<>\n]*>/;
const PULUMI_STACK_SUBS = new Set(['stack', 'up', 'preview', 'refresh', 'destroy', 'config', 'import', 'state', 'cancel', 'watch', 'logs', 'history']);
function lintCommand(cmd) {
  const ph = cmd.match(PLACEHOLDER_RE);
  if (ph) {
    throw new AskError(`--command contains the placeholder ${ph[0]}: the captain pastes it as written and cannot fill it in. Look the real value up first (for AWS_PROFILE, read it from the aws config) and file the command with it; if only they can supply it, file --kind question and ask for it`);
  }
  for (const line of cmd.split('\n')) {
    const words = line.trim().split(/\s+/);
    const at = words.indexOf('pulumi');
    if (at < 0 || !PULUMI_STACK_SUBS.has(words[at + 1])) continue;
    const m = line.match(/(?:--stack|\s-s)(?:=|\s+)(\S+)/);
    const stack = m ? m[1].replace(/^["']|["']$/g, '') : '';
    if (stack.split('/').length !== 3 || stack.split('/').some((x) => !x)) {
      throw new AskError('--command runs pulumi without a fully qualified stack: add --stack <org>/<project>/<stack> so it does not depend on which stack is selected in the captain\'s shell');
    }
    if (words[at + 1] === 'stack' && !/--cwd\b|\s-C\s|(^|&&|;)\s*cd\s/.test(cmd) && /\bstack\s+(output|export|graph)\b/.test(line)) {
      throw new AskError('--command reads pulumi stack outputs without saying which project directory: add --cwd <path to the pulumi project> (or cd there first)');
    }
  }
}

// Refuses a record whose kind does not fit what it says. Only the fields the
// caller supplied are checked for belonging, so an old record still updates;
// the content checks run whenever the caller touches what decides the kind.
function checkKindFit(rec, f, flags) {
  for (const [field, [kinds, flag]] of Object.entries(FIELD_KINDS)) {
    const v = f[field];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    if (!kinds.includes(rec.kind)) throw new AskError(`${flag} belongs to a ${kinds.join(' or ')} ask, not a ${rec.kind}`);
  }
  if (!['kind', 'title', 'options', 'waiting_on', 'subject'].some((k) => f[k] !== undefined)) return;
  const reviewish = rec.kind === 'question' || rec.kind === 'command' || (rec.kind === 'signoff' && (rec.subject ?? 'other') === 'other');
  if (reviewish && !flags.notAReview) {
    const opt = (rec.options || []).find((o) => REVIEWED_OPTION_RE.test(o.label));
    if (REVIEW_TITLE_RE.test(rec.title) || opt) {
      throw new AskError(`"${opt ? opt.label : rec.title}" reads as a review someone asked of the captain, not a ${rec.kind}: ${USE_REVIEW} (--not-a-review only when the title merely names something called review)`);
    }
  }
  if (rec.kind === 'wait' && rec.waiting_on && CAPTAIN_RE.test(rec.waiting_on)) {
    throw new AskError(`a wait is on someone else, but --waiting-on "${rec.waiting_on}" names the captain: ${USE_REVIEW}, finished firstmate work is --kind signoff, and a quick call is --kind question`);
  }
}

// Applies the fields a caller supplied onto a record; absent fields are kept.
// flags: creating and reclassify allow a kind change; notAReview skips the review-wording guard.
// Only the first answer to a held task settles it, so a second open ask linked
// to the same task would have its answer refused by the keyed intake.
function refuseSecondLinkedAsk(asksDir, rec) {
  const other = listAsks(asksDir).find((r) => r.id !== rec.id && r.task === rec.task
    && (r.task_home || null) === (rec.task_home || null) && (r.status === 'open' || r.status === 'sleeping'));
  if (!other) return;
  throw new AskError(`${other.id} is already open on held task ${rec.task}, and only one ask can answer a held task. File this one without --task (it reaches firstmate as a plain note), or hold a separate task for it first (fm-captain-hold.sh hold <new-task-id> ...) and pass that id.`);
}

// `add --task` links an ask to a task the captain's answer releases, and only a task held for
// the captain accepts that answer (fm-captain-hold.sh answer). Filing against any other task
// loses the answer later, so the link is checked when the ask is filed, against the home that
// owns the task. FM_ASK_CAPTAIN_HOLD_BIN replaces the hold script for tests.
export function requireCaptainHeldTask(task, taskHome, env = process.env) {
  const bin = env.FM_ASK_CAPTAIN_HOLD_BIN || path.join(path.dirname(fileURLToPath(import.meta.url)), 'fm-captain-hold.sh');
  const childEnv = { ...env };
  if (taskHome) {
    childEnv.FM_HOME = path.resolve(taskHome);
    for (const k of ['FM_STATE_OVERRIDE', 'FM_DATA_OVERRIDE', 'FM_CONFIG_OVERRIDE', 'FM_ROOT_OVERRIDE']) delete childEnv[k];
  }
  const r = spawnSync('bash', [bin, 'open', task, '--distinguish-absent'], { env: childEnv, encoding: 'utf8' });
  if (r.status === 0) return;
  const where = taskHome ? `in ${path.resolve(taskHome)}` : 'in this home';
  const fix = `Hold it for the captain first: fm-captain-hold.sh hold ${task} --reason "<what the captain decides>" (add --title and --repo if the task does not exist yet), then file the ask with --task ${task}. Or file the ask without --task.`;
  if (r.status === 1) throw new AskError(`--task ${task} is not a task held for the captain ${where}, so the captain's answer could not release it. ${fix}`);
  if (r.status === 3) throw new AskError(`--task ${task} does not exist ${where}. ${fix}`);
  throw new AskError(`could not check that --task ${task} is held for the captain ${where} (fm-captain-hold.sh open exited ${r.status ?? 'without a status'}${r.error ? `: ${r.error.message}` : ''}). Fix that and file the ask again.`);
}

export function applyFields(rec, f, now = new Date(), flags = {}) {
  if (f.title !== undefined) rec.title = oneLine(f.title, 'title');
  if (f.key !== undefined) rec.key = slug(f.key);
  if (f.kind !== undefined) {
    if (!KINDS.has(f.kind)) throw new AskError(`kind must be one of ${KIND_LIST}: ${f.kind} (fm-ask.sh kinds says which section each shows in)`);
    if (rec.kind && rec.kind !== f.kind && !flags.creating && !flags.reclassify) {
      throw new AskError(`${rec.id} is a ${rec.kind}; change its kind with fm-ask.sh reclassify ${rec.id} --kind ${f.kind}`);
    }
    rec.kind = f.kind;
  }
  if (f.links !== undefined) rec.links = f.links.map(cleanLink);
  if (f.chips !== undefined) rec.chips = f.chips.map((c) => oneLine(c, 'chip'));
  if (f.since !== undefined) rec.since = f.since === null ? null : oneLine(f.since, 'since');
  if (f.context !== undefined) rec.context = f.context === null ? null : String(f.context).replace(/\r/g, '').trim() || null;
  if (f.options !== undefined) {
    rec.options = f.options.map((o) => {
      const opt = {
        label: oneLine(o.label, 'option label'),
        detail: o.detail ? oneLine(o.detail, 'option detail') : null,
        who: cleanWho(o.who),
        recommended: false,
      };
      if (o.verb) {
        if (!VERBS.has(o.verb)) throw new AskError(`an option verb must be go, hold, changes or drop: ${o.verb}`);
        opt.verb = o.verb;
        for (const k of ['label_all', 'label_rest', 'detail_all', 'tick']) if (o[k]) opt[k] = oneLine(o[k], `option ${k}`);
      }
      return opt;
    });
  }
  if (f.recommend !== undefined) {
    const i = Number(f.recommend);
    if (!Number.isInteger(i) || i < 1 || i > rec.options.length) {
      throw new AskError(`--recommend must name an option between 1 and ${rec.options.length}`);
    }
    rec.options.forEach((o, idx) => { o.recommended = idx === i - 1; });
  }
  if (f.command !== undefined) {
    rec.command = f.command === null ? null : String(f.command).trim() || null;
    if (rec.command && !looksRunnable(rec.command)) {
      throw new AskError(`--command "${oneLine(rec.command.split('\n')[0], 'command').slice(0, 80)}" reads as an instruction for the captain, not a shell command. A step in a browser or app is --kind action: fm-ask.sh add --kind action --place Buildkite --step "Open the build and press Retry on the failed job" --link Build=https://... --title "..." (--command is only for text the captain pastes into a terminal)`);
    }
    if (rec.command) lintCommand(rec.command);
  }
  if (f.expect !== undefined) rec.expect = f.expect === null || f.expect === '' ? null : oneLine(f.expect, 'expect');
  if (f.place !== undefined) rec.place = f.place === null ? null : oneLine(f.place, 'place');
  if (f.steps !== undefined) rec.steps = f.steps.map((t) => oneLine(t, 'step'));
  if (f.waiting_on !== undefined) rec.waiting_on = f.waiting_on === null ? null : oneLine(f.waiting_on, 'waiting on');
  if (f.next !== undefined) rec.next = f.next === null || f.next === '' ? null : oneLine(f.next, 'next');
  if (f.checked_at !== undefined) rec.checked_at = f.checked_at === null || f.checked_at === '' ? null : isoTime(f.checked_at, now);
  if (f.task !== undefined) rec.task = f.task === null ? null : oneLine(f.task, 'task');
  if (f.task_home !== undefined) rec.task_home = f.task_home === null ? null : path.resolve(f.task_home);
  if (flags.oneAskPerTask && rec.task && (f.task !== undefined || f.task_home !== undefined)) refuseSecondLinkedAsk(flags.oneAskPerTask, rec);
  if (f.release !== undefined) rec.release = Boolean(f.release);
  if (f.multi !== undefined) rec.multi = Boolean(f.multi);
  if (f.subject !== undefined) {
    if (!SUBJECTS.has(f.subject)) throw new AskError(`subject must be pr, prready, plan, design, branch or other: ${f.subject}`);
    rec.subject = f.subject;
  }
  if (f.items !== undefined) {
    rec.items = f.items.map(cleanItem);
    if (new Set(rec.items.map((i) => i.key)).size !== rec.items.length) throw new AskError('item keys must be unique');
  }
  if (f.source !== undefined) {
    if (!SOURCES.has(f.source)) throw new AskError(`source must be firstmate, github-drafts or github-mergeable: ${f.source}`);
    rec.source = f.source;
  }
  if (f.source_ref !== undefined) rec.source_ref = f.source_ref === null ? null : oneLine(f.source_ref, 'source ref');
  if (f.requested_by !== undefined) rec.requested_by = f.requested_by === null ? null : oneLine(f.requested_by, 'requested by');
  if (f.requested_at !== undefined) rec.requested_at = f.requested_at === null ? null : isoTime(f.requested_at, now, 'requested-at');
  if (f.urgent !== undefined) rec.urgent = f.urgent === null || f.urgent === '' ? null : oneLine(f.urgent, 'urgent');
  checkKindFit(rec, f, flags);
  if (rec.kind === 'review') {
    rec.items ??= [];
    rec.urgent ??= null;
    rec.requested_at ??= rec.created_at || now.toISOString();
    if (!rec.requested_by) throw new AskError('a review needs --requested-by <who asked the captain for it>');
    if (!(rec.options || []).length) {
      rec.options = REVIEW_ACTIONS.map((o) => ({ ...o, recommended: false }));
    } else if (!rec.options.some((o) => o.verb === 'go')) {
      throw new AskError('a review needs a go option (--verb go on one --option)');
    }
  }
  if (rec.kind === 'signoff') {
    rec.urgent ??= null;
    rec.subject ??= 'other';
    rec.items ??= [];
    if (rec.subject === 'design' && (flags.creating || f.items !== undefined || f.subject !== undefined)) checkDesignItems(rec.items, flags.dataRoots ?? servedDataRoots());
    rec.source ??= 'firstmate';
    rec.source_ref ??= null;
    if (!(rec.options || []).length) {
      rec.options = SIGNOFF_ACTIONS[rec.subject].map((o) => ({ ...o, recommended: false }));
    } else if (!rec.options.some((o) => o.verb === 'go')) {
      throw new AskError('a signoff needs a go option (--verb go on one --option)');
    }
  }
  if (rec.kind === 'wait' && !rec.waiting_on) throw new AskError('a wait needs --waiting-on <who>');
  if (rec.kind === 'command' && !rec.command) throw new AskError('a command ask needs --command <cmd>');
  if (rec.kind === 'action') {
    rec.steps ??= [];
    rec.place ??= null;
    if (!rec.place) throw new AskError('an action ask needs --place <where the captain does it, e.g. Buildkite>');
    if (!rec.steps.length) throw new AskError('an action ask needs at least one --step <what to do>');
    if (!(rec.options || []).length) rec.options = ACTION_OPTIONS.map((o) => ({ ...o, recommended: false }));
  }
  if (rec.release && !rec.task) throw new AskError('--release needs --task <task-id>');
  if (rec.multi && (rec.options || []).length < 2) throw new AskError('--multi lets the captain pick several options, so it needs at least two --option');
  return rec;
}

export function addAsk(asksDir, fields, now = new Date(), flags = {}) {
  if (fields.title === undefined) throw new AskError('add needs --title');
  if (fields.kind === undefined) throw new AskError(`add needs --kind (${KIND_LIST}); fm-ask.sh kinds says which section each shows in`);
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
      expect: null,
      waiting_on: null,
      next: null,
      checked_at: null,
      task: null,
      task_home: null,
      release: false,
      multi: false,
      status: 'open',
      until: null,
      created_at: at,
      updated_at: at,
      closed_at: null,
      revision: 1,
      answer: null,
      outcome: null,
    }, { ...fields, key: undefined }, now, { ...flags, creating: true });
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

export function updateAsk(asksDir, id, fields, now = new Date(), flags = {}) {
  return mutateAsk(asksDir, id, (rec) => applyFields(rec, fields, now, flags), now);
}

// Moves open or sleeping asks to another kind, rewriting what the new kind needs
// (actions, items) and dropping what it cannot carry. Every id is converted and
// checked before any record is written, so one bad id changes nothing.
export function reclassifyAsks(asksDir, ids, target, extra = {}, now = new Date(), flags = {}) {
  if (!ids.length) throw new AskError('reclassify needs at least one ask id');
  if (!KINDS.has(target)) throw new AskError(`kind must be one of ${KIND_LIST}: ${target}`);
  return withLock(asksDir, () => {
    const out = ids.map((id) => {
      const rec = readAsk(asksDir, id);
      if (rec.status !== 'open' && rec.status !== 'sleeping') throw new AskError(`${id} is already ${rec.status}; only an open or sleeping ask is reclassified`);
      return convertKind(rec, target, extra, now, flags);
    });
    for (const rec of out) writeJsonAtomic(recordPath(asksDir, rec.id), rec);
    return out;
  });
}

function convertKind(old, target, extra, now, flags) {
  const rec = structuredClone(old);
  const from = rec.kind || 'question';
  rec.kind = target;
  if (target !== 'wait') rec.waiting_on = null;
  if (target === 'action' && from === 'command' && rec.command && !(rec.steps || []).length && extra.steps === undefined) rec.steps = [rec.command];
  if (target !== 'command') { rec.command = null; rec.expect = null; }
  if (target !== 'question') rec.multi = false;
  if (target !== 'action') { delete rec.place; delete rec.steps; }
  if (target !== 'review') { delete rec.requested_by; delete rec.requested_at; }
  if (target !== 'signoff') { delete rec.subject; delete rec.source; delete rec.source_ref; }
  if (!ITEMIZED.has(target)) {
    delete rec.items; delete rec.urgent;
    rec.options = target === 'wait' ? [] : (rec.options || []).map(({ verb, label_all, label_rest, detail_all, tick, ...o }) => o);
  } else {
    if (!(rec.items || []).length) {
      const link = (rec.links || [])[0];
      rec.items = [cleanItem(link ? { label: link.label, url: link.url } : { label: rec.title }, 0)];
    }
    if (!(ITEMIZED.has(from) && (rec.options || []).some((o) => o.verb === 'go'))) {
      rec.options = [];
      for (const it of rec.items) it.answer = null;
      rec.answer = null;
      rec.status = 'open';
      rec.until = null;
    }
  }
  const fields = { kind: target };
  for (const k of ['waiting_on', 'command', 'expect', 'place', 'steps', 'requested_by', 'requested_at', 'urgent', 'subject']) if (extra[k] !== undefined) fields[k] = extra[k];
  applyFields(rec, fields, now, { ...flags, reclassify: true });
  rec.revision = old.revision + 1;
  rec.updated_at = now.toISOString();
  return rec;
}

export function reopenAsk(asksDir, id, now) {
  return mutateAsk(asksDir, id, (rec) => {
    rec.status = 'open';
    rec.until = null;
    rec.answer = null;
    rec.outcome = null;
    rec.closed_at = null;
    for (const it of rec.items || []) it.answer = null;
    return rec;
  }, now);
}

export function recordAnswer(rec, answer, now = new Date()) {
  if (rec.kind === 'wait') throw new AskError(`${rec.id} is a wait on ${rec.waiting_on}; there is nothing to answer`);
  if (isItemized(rec)) throw new AskError(`${rec.id} is a ${rec.kind}; answer it with one of its actions`);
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

// Records one press on a signoff: the named item, or every item without an
// answer. Returns {rec, done, option, targets}; `done` is true once nothing is
// left unanswered, and only then does the record itself become answered (or, when
// every answer was hold, sleep with no wake time: "on hold").
export function recordSignoffAnswer(rec, a, now = new Date()) {
  if (!isItemized(rec)) throw new AskError(`${rec.id} is not a signoff or review`);
  if (rec.status !== 'open' && rec.status !== 'sleeping') throw new AskError(`${rec.id} is already ${rec.status}`);
  const option = (rec.options || []).find((o) => o.label === a.choice && o.verb);
  if (!option) throw new AskError(`"${a.choice}" is not one of ${rec.id}'s sign-off actions`);
  const at = now.toISOString();
  const note = a.note ? String(a.note).trim() || null : null;
  let targets;
  if (a.item) {
    const it = rec.items.find((i) => i.key === a.item);
    if (!it) throw new AskError(`${rec.id} has no item ${a.item}`);
    if (it.answer) throw new AskError(`${a.item} already has an answer`);
    targets = [it];
  } else {
    if (rec.subject === 'design' && rec.items.length > 1 && option.verb === 'go') {
      throw new AskError(`${rec.id} lists designs to choose between; press go on the one you pick (--item <key>)`);
    }
    targets = rec.items.filter((i) => !i.answer);
    if (rec.items.length && !targets.length) throw new AskError(`every item of ${rec.id} already has an answer`);
  }
  for (const it of targets) it.answer = { verb: option.verb, note, at, note_id: a.note_id ?? null };
  const done = rec.items.every((i) => i.answer);
  if (done) {
    const hold = rec.items.length ? rec.items.every((i) => i.answer.verb === 'hold') : option.verb === 'hold';
    rec.answer = {
      at, via: a.via, action: hold ? 'later' : 'answer', choice: option.label, note, until: null,
      request_id: a.request_id ?? null, note_id: a.note_id ?? null, delivery: a.delivery ?? null,
    };
    rec.status = hold ? 'sleeping' : 'answered';
    rec.until = null;
  } else {
    rec.status = 'open';
  }
  return { rec, done, option, targets };
}

// What the sign-offs already say about each PR, shared by every source that files
// them from GitHub (the dashboard's draft source and bin/fm-pr-mergeable.mjs) so
// the two can never disagree. A closed sign-off covers its PR at the head it was
// filed for, so closing an answered one does not file it again; a closed record from
// a GitHub source covers only the items it had answered. `filed(source)` is the set
// of PR urls an open sign-off from any other source already holds.
export function signoffCoverage(signoffs) {
  const covered = new Map();
  for (const r of signoffs.filter((x) => x.status === 'closed')) {
    for (const i of r.items || []) {
      if (GITHUB_SOURCES.has(r.source) && !i.answer) continue;
      covered.set(i.url, [...(covered.get(i.url) || []), i.head || null]);
    }
  }
  const open = signoffs.filter((r) => r.status !== 'closed');
  return {
    open,
    isCovered: (url, head) => (covered.get(url) || []).some((h) => !h || h === head),
    heads: (url) => (covered.get(url) || []).filter(Boolean),
    filed: (source) => new Set(open.filter((r) => r.source !== source).flatMap((r) => (r.items || []).map((i) => i.url))),
  };
}

// Brings a held signoff back: the items that were only held ask again.
export function wakeSignoff(rec) {
  for (const it of rec.items || []) if (it.answer && it.answer.verb === 'hold') it.answer = null;
  rec.answer = null;
  rec.status = 'open';
  rec.until = null;
  return rec;
}

export function answerFromChat(asksDir, id, { text, choice, item }, now = new Date()) {
  return mutateAsk(asksDir, id, (rec) => isItemized(rec)
    ? recordSignoffAnswer(rec, { via: 'chat', choice, note: text, item, delivery: 'chat' }, now).rec
    : recordAnswer(rec, {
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
  let lastItem = null;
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
      case '--subject': f.subject = take(i, a); i += 1; break;
      case '--source': f.source = take(i, a); i += 1; break;
      case '--source-ref': f.source_ref = take(i, a); i += 1; break;
      case '--ready-branch': f.ready_branch = take(i, a); i += 1; break;
      case '--item':
        lastItem = { label: take(i, a) };
        (f.items ??= []).push(lastItem);
        i += 1;
        break;
      case '--item-key': case '--item-url': case '--item-path': case '--item-branch': case '--item-repo': case '--item-number': case '--item-commits':
        if (!lastItem) throw new AskError(`${a} must follow the --item it describes`);
        lastItem[a.slice('--item-'.length)] = take(i, a); i += 1;
        break;
      case '--no-items': f.items = []; break;
      case '--verb':
        if (!lastOption) throw new AskError('--verb must follow the --option it describes');
        lastOption.verb = take(i, a); i += 1;
        break;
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
      case '--expect': f.expect = take(i, a); i += 1; break;
      case '--place': f.place = take(i, a); i += 1; break;
      case '--step': (f.steps ??= []).push(take(i, a)); i += 1; break;
      case '--no-steps': f.steps = []; break;
      case '--waiting-on': f.waiting_on = take(i, a); i += 1; break;
      case '--next': f.next = take(i, a); i += 1; break;
      case '--checked-at': f.checked_at = take(i, a); i += 1; break;
      case '--task': f.task = take(i, a); i += 1; break;
      case '--task-home': f.task_home = take(i, a); i += 1; break;
      case '--release': f.release = true; break;
      case '--multi': f.multi = true; break;
      case '--single': f.multi = false; break;
      case '--requested-by': f.requested_by = take(i, a); i += 1; break;
      case '--requested-at': f.requested_at = take(i, a); i += 1; break;
      case '--urgent': f.urgent = take(i, a); i += 1; break;
      case '--not-urgent': f.urgent = null; break;
      case '--not-a-review': flags.notAReview = true; break;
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
      flags.oneAskPerTask = asks;
      if (f.task) requireCaptainHeldTask(f.task, f.task_home, env);
      emit(addAsk(asks, f.ready_branch === undefined ? f : readyBranchFields(f), new Date(), flags), flags.json);
      return 0;
    }
    case 'update': {
      const [id, ...more] = rest;
      const { f, flags } = parseFieldArgs(more);
      flags.oneAskPerTask = asks;
      emit(updateAsk(asks, id, f, new Date(), flags), flags.json);
      return 0;
    }
    case 'reopen': {
      const [id, ...more] = rest;
      const { f, flags } = parseFieldArgs(more);
      flags.oneAskPerTask = asks;
      reopenAsk(asks, id);
      emit(Object.keys(f).length ? updateAsk(asks, id, f, new Date(), flags) : readAsk(asks, id), flags.json);
      return 0;
    }
    case 'reclassify': {
      const ids = [];
      let i = 0;
      while (i < rest.length && !rest[i].startsWith('--')) ids.push(rest[i++]);
      const { f, flags } = parseFieldArgs(rest.slice(i));
      const { kind, ...extra } = f;
      if (!kind) throw new AskError('reclassify needs --kind <kind>');
      const other = Object.keys(extra).filter((k) => !['waiting_on', 'command', 'expect', 'place', 'steps', 'requested_by', 'requested_at', 'urgent', 'subject'].includes(k));
      if (other.length) throw new AskError(`reclassify changes only the kind and what it needs; use update for ${other.join(', ')}`);
      for (const rec of reclassifyAsks(asks, ids, kind, extra, new Date(), flags)) emit(rec, flags.json);
      return 0;
    }
    case 'kinds': {
      for (const [kind, section] of Object.entries(KIND_SECTION)) process.stdout.write(`${kind}\t${SECTIONS[section]}\n`);
      return 0;
    }
    case 'answer': {
      const [id, ...more] = rest;
      let text = null;
      let choice = null;
      let item = null;
      let via = null;
      let json = false;
      for (let i = 0; i < more.length; i += 1) {
        if (more[i] === '--text' && i + 1 < more.length) { text = more[i + 1]; i += 1; }
        else if (more[i] === '--item' && i + 1 < more.length) { item = more[i + 1]; i += 1; }
        else if (more[i] === '--choice' && i + 1 < more.length) { choice = more[i + 1]; i += 1; }
        else if (more[i] === '--via' && i + 1 < more.length) { via = more[i + 1]; i += 1; }
        else if (more[i] === '--json') json = true;
        else throw new AskError(`unknown argument: ${more[i]}`);
      }
      if (via !== 'chat') throw new AskError('answer records a chat answer: pass --via chat (the dashboard records its own)');
      if (!text && !choice) throw new AskError('answer needs --text and/or --choice');
      emit(answerFromChat(asks, id, { text, choice, item }), json);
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
