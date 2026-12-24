// fm-dashboard.mjs - the firstmate dashboard server.
//
// bin/fm-dashboard.sh starts, stops and describes this process and owns the
// operator-facing usage; this file owns the HTTP surface. It renders the ask
// records owned by bin/fm-ask.mjs plus the waiting-on holds in
// state/captain-view.json, pushes every change to open pages over server-sent
// events, and raises a desktop notification when a question needs the captain,
// and once when a sign-off has waited a day (state/dashboard/signoff-nudges.json
// remembers which were sent).
// It also shows this home's backlog (through bin/fm-tasks-axi.sh) and a feed of
// finished work, and hands a "work on this now" request for a queued item to
// firstmate the same way it hands over answers.
//
// HTTP surface (127.0.0.1 only):
//   GET  /                   the page (bin/fm-dashboard-ui/)
//   GET  /api/state          the current snapshot (schema fm-dashboard-state.v1)
//   GET  /api/events         server-sent events; one `state` event per change
//                            Either takes ?view=summary: no done feed or backlog items,
//                            plus `counts` (order.cjs counts(): the asks' counts and the page's
//                            header counters, its PR counters null while the GitHub read is off)
//                            and `now` (ask ids that need the captain, in
//                            the page's order, from bin/fm-dashboard-ui/order.cjs), `review`
//                            (ids of the reviews others asked the captain for, urgent first) and
//                            `signoff` (ids of the finished work waiting on the captain's go-ahead).
//                            Both views carry `fleet` and `prs` (below).
//   POST /api/answer         answer, defer, drop or bring back one ask (JSON, see answer());
//                            a sign-off or review is answered with one of its actions, for one item or all
//   POST /api/work           ask firstmate to start a queued item, turn a held one into a
//                            question, or check or stop a wait (see work())
//   POST /api/work/nudge     remind firstmate of a request it has not picked up (see nudge())
//   POST /api/pr/dismiss     take one PR, or every PR in its repo, off the captain's list with a
//                            reason, and tell firstmate (see dismissPr())
//   POST /api/pr/restore     put a dismissed PR or repo back, and tell firstmate (see restorePr())
//   POST /api/pr/send        hand one PR to firstmate with a note (see sendPr())
//   POST /api/open           open a local file the page shows in its default app (see openFile())
//   GET  /files/<abs path>   a file under a home's data/ folder, read-only (see servable()): each
//                            path segment percent-encoded, so a page's relative assets resolve; a
//                            folder serves its index.html or a list of its .html pages
// A sign-off or review item whose path is an image, an .html page, or a folder of pages carries
// `view` {kind: image|page|folder, url, bytes|pages} in the snapshot, and the page shows the image
// inline or opens the page in a new tab; any other path still goes through POST /api/open.
// Served files carry a sandbox CSP, so a page runs in an opaque origin: its scripts work, but it
// cannot read or post to this server (and has no localStorage).
// Every request must carry a Host of 127.0.0.1:<port> or localhost:<port>, which
// blocks DNS rebinding. Responses carry no CORS headers, so no other origin can
// read them. A POST must also carry an Origin of this server and a JSON content
// type, which a cross-site form or script cannot send without a preflight this
// server never grants. POST /api/answer also takes a local app that sends no
// Origin and the header X-Firstmate-Client: herdr; the answer is then recorded
// via herdr. A browser cannot add that header cross-site without a preflight,
// and a request with any foreign Origin is refused whatever its headers.
//
// Runtime record: state/dashboard/server.json (schema fm-dashboard-server.v1:
// pid, port, url, home, started_at), written once listening and removed on a
// clean exit. Work requests sent from the page are kept in
// state/dashboard/work.json (task id, or "check:<wait id>" / "stop:<wait id>" ->
// {verb, at, note, request_id, note_id, delivery, nudges, nudged_at}) so a reload
// still shows them. A task holds one request per verb at a time: until firstmate
// acknowledges it, another request replays it. A wait's latest request is shown
// as `request` on its ask or waiting hold. A PR sent to firstmate is kept there as "pr:<url>" with
// its latest send only: two sends with different notes are two instructions, and only a retried
// request id replays.
//
// PR dismissals are a captain preference, so they live in data/dashboard/pr-dismissals.json (mode
// 600) and outlive a state reset: {v: 1, items: {<pr url> | "repo:<owner>/<name>" (lower case):
// {reason, note, scope: pr|repo, at, request_id, note_id, delivery, repo, url}}}. A per-PR entry is
// dropped only when an ok, uncapped read lists that URL nowhere; a repo entry lasts until restored.
//
// Backlog rows carry the item's full title (read with `show --full` when the
// list shortens it, minus the links tasks-axi prints after it), a headline and
// summary split from it, the project, what the item waits on (the captain, a
// date, other work, or the person a captain-view waiting-on card names), its
// links and its created date, so the page can read as sentences rather than
// notes. A note may carry a block of labelled plain-fields lines (docs/
// configuration.md "Backlog plain fields"); they come through as `fields`, and
// a Summary there replaces the summary read from the body. Done status lines
// carry `sentence` (the note up to its first sentence end) and `more` (the rest).
//
// The done feed covers the last DONE_DAYS days and merges four sources: asks
// closed in that window (with the captain's answer, minus test asks and
// same-day repeats), `done` status lines in state/*.status that carry an at=
// stamp, backlog items whose closed date falls in it (minus held items an ask
// settled), and PRs the gh user authored that merged in it. The GitHub read is
// cached for GITHUB_TTL_MS and
// is skipped when config/dashboard-github (or FM_DASHBOARD_GITHUB) says off.
//
// `prs` comes from one bin/fm-prs.sh mine review read on a PRS_TTL_MS (2 min) cache, read again at
// once when a state/*.status line carries a pr= URL not seen before; the last good read is kept in
// state/dashboard/prs-cache.json and shown after a restart until a fresh one lands. Shape:
//   { status: off|pending|ok|error, error, checked_at (last attempt), read_at (last good read),
//     refresh_s, capped: [mine|review cut at the
//     page cap], merged_today: [{url, at, repo, number, ref, title}] (from the done feed's GitHub read),
//     mine: [row], asked: [row], dismissed: [{key, scope, reason, at, repo, url}] }
//   row: { url, repo, number, ref, title, author, draft, stage (fm-prs.sh), age_days, checks,
//          failing_checks, sync, review, requested, changes_requested_by, threads_open, reply_needed,
//          merge_queue, base, why, owner, worker {id, home, label, state} | null, live, need,
//          dismissed {key, reason, scope, at} | null, with_firstmate {at, note, acknowledged} | null }
// A dismissed row has no need and leaves every PR count (order.cjs counts); a row sent to firstmate
// leaves prs_need while its note is unacknowledged.
// `mine` are the captain's open PRs and `asked` the reviews others asked of them. live is true while
// a working, waiting or blocked worker owns the PR (its pr, or fm-prs.sh's owner). need {level:
// bad|warn, text} says why a PR of the captain's that no live worker owns waits on them (prNeed):
// failing checks (bad), changes asked, approved and unmerged, a conflict, or comments to answer;
// a draft is flagged only for changes or approval, a merge-queue PR never. While the GitHub read is
// off the block is status off with empty lists.
//
// An opt-in source (config/dashboard-draft-prs `on`, off by default, and never while the GitHub
// read is off) turns the captain's own draft PRs into sign-off asks from the same read, one ask per stack of drafts (a PR whose base branch is another's head
// branch), found again by source_ref. A stack a sign-off ask firstmate filed already holds is left
// to that ask. The record is rewritten only when the set of PRs changes and closed once none is a
// draft; checks, comments and the checked-at time are overlaid on each snapshot and never stored,
// so a fact refresh cannot make a press fail as stale. config/dashboard-draft-prs-ignore lists
// owner/repo names to leave out.
//
// `fleet` is every home's workers, read only from the summary each home publishes
// (bin/fm-fleet-snapshot.sh --secondmate-home-summary): this home's state/home-summary.json,
// a local secondmate's <home>/state/home-summary.json, and a remote one's cached copy under
// state/secondmate-summary-cache/ (FM_SNAPSHOT_CACHE_DIR), for each route in data/secondmates.md.
// It never runs a command in another home. Shape:
//   { counts: {homes, workers, working, running, waiting, blocked, done, failed, ended, idle_homes, unreachable},
//     homes: [{ id ("main" for this home), label, kind: main|secondmate, parent, scope,
//               source: live|local-ledger|remote-ledger-cache, reachable, observed_at, reason,
//               open: {backend, target} | null,
//               workers: [{ id, kind: ship|scout, project, title, state, detail, harness, model,
//                           effort, since, last_event_at, pr, report, waiting_on, question, open,
//                           unknown, ended, idle, stage, active_at, notes: [{state, note, at}] }] }] }
// state is working, waiting (paused or parked), blocked (also any open question), done or failed;
// unknown reads as waiting with detail "State unknown" and unknown: true. A worker whose session
// has closed (its summary endpoint is absent or dead, or it never had one) is ended: true, so it is
// not read as stuck; one whose harness last reported idle at its prompt is idle: true, so it is
// not read as silent. A kind=pr-merge record is a merge question's bookkeeping, never a worker,
// and is left out. counts.working tallies the raw state; counts.running is order.cjs isRunning, the
// one meaning of running every surface shows. stage, active_at and notes
// come from the summary (bin/fm-fleet-snapshot.sh owns them); with the GitHub read on, a worker
// whose PR is under review moves to stage review, and one whose PR merged to landed. Workers come sorted: blocked, working,
// waiting, done, failed, then oldest first. A summary without workers[] falls back to its
// endpoints[] ids. A home whose summary is missing, unreadable or older than 15 minutes is
// reachable: false with a plain reason, and keeps its last workers. The summary files are on the
// 2 s change poll; a newly registered secondmate is picked up by the 15 s refresh.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  AskError, addAsk, applyFields, closeAsk, homeDirs, listAsks, migrateBranchSignoffs, mutateAsk, parseUntil, readAsk, recordAnswer, recordSignoffAnswer, signoffCoverage, validId,
  wakeSignoff, withLock, isItemized,
} from './fm-ask.mjs';

const FmOrder = createRequire(import.meta.url)('./fm-dashboard-ui/order.cjs');

const UI_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/order.cjs': ['order.cjs', 'text/javascript; charset=utf-8'],
  '/layout.js': ['layout.js', 'text/javascript; charset=utf-8'],
  '/harbour.js': ['harbour.js', 'text/javascript; charset=utf-8'],
  '/deck.js': ['deck.js', 'text/javascript; charset=utf-8'],
  '/fleet.js': ['fleet.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
  + "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
// What GET /files/ serves, by extension of the file's real path; anything else is refused.
const FILE_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif']);
const PAGE_EXTS = new Set(['.html', '.htm']);
const FILES_CSP = 'sandbox allow-scripts allow-forms allow-popups allow-modals';
const POLL_MS = 2000;
const WAKE_CHECK_MS = 15000;
const DEBOUNCE_MS = 200;
const HEARTBEAT_MS = 25000;
const BODY_LIMIT = 64 * 1024;
// Delivery runs while the ask lock is held, so it must finish well inside the
// lock's 30 s staleness window.
const DELIVERY_TIMEOUT_MS = 20000;
const ACTIONS = new Set(['answer', 'later', 'drop', 'wake', 'request']);
// What a sign-off row can ask firstmate for besides answering: fix a failing check, or answer comments.
const ITEM_REQUESTS = { fix: 'Have Firstmate fix it', comments: 'Have Firstmate answer them' };
// A nudge re-rings a start request at most this often.
const NUDGE_GAP_MS = 60000;
// What a work request asks firstmate to do. start, decide, close act on a backlog item;
// check, stop act on a wait, and their records are keyed "<verb>:<wait id>".
const VERBS = new Set(['start', 'decide', 'close', 'check', 'stop']);
const WAIT_VERBS = ['check', 'stop'];
const REQUEST_TEXT = {
  start: 'work on this now', decide: 'make this a question now', close: 'close this if it is already done', check: 'check this wait now', stop: 'stop waiting',
};
// Why the captain took a PR off their list, as the page offers it.
const PR_REASONS = { personal: 'Personal repo', 'not-mine': 'Not mine to act on', closing: 'I\'ll close it', other: 'Other' };
const NUDGE_NAME = { start: 'start', decide: 'question', close: 'close', check: 'check', stop: 'stop' };
const DONE_DAYS = 30;
const DAY_MS = 86400000;
const BACKLOG_TTL_MS = 30000;
const GITHUB_TTL_MS = 5 * 60000;
const PRS_TTL_MS = 2 * 60000;
const STATUS_TAIL_BYTES = 256 * 1024;
const FLEET_STALE_MS = 15 * 60000;
const SUMMARY_MAX_BYTES = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function oneLine(value, max) {
  const s = String(value ?? '').replace(/\s*\n\s*/g, ' / ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (s.length > max) throw new HttpError(400, `text is longer than ${max} characters`);
  return s;
}

function parseArgs(argv) {
  const out = { port: 4390 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && i + 1 < argv.length) {
      out.port = Number(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('--port must be 0-65535');
  return out;
}

function readSetting(configDir, name) {
  try {
    for (const raw of fs.readFileSync(path.join(configDir, name), 'utf8').split('\n')) {
      const line = raw.replace(/#.*/, '').trim();
      if (line) return line;
    }
  } catch {
    // absent or unreadable: default
  }
  return '';
}

// Reads one TOON table (`name[N]{a,b,c}:` then indented comma rows) as
// objects; a `-` cell reads as empty.
export function parseToonTable(text) {
  const lines = String(text).split('\n');
  const at = lines.findIndex((l) => /^\w+\[\d+\]\{[^}]*\}:\s*$/.test(l));
  if (at < 0) return [];
  const fields = /\{([^}]*)\}/.exec(lines[at])[1].split(',');
  const rows = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith('  ')) break;
    const cells = [];
    let i = 2;
    while (i <= line.length) {
      if (line[i] === '"') {
        let v = '';
        i += 1;
        while (i < line.length && line[i] !== '"') {
          if (line[i] === '\\' && i + 1 < line.length) {
            const c = line[i + 1];
            v += c === 'n' ? '\n' : c === 't' ? '\t' : c;
            i += 2;
          } else {
            v += line[i];
            i += 1;
          }
        }
        cells.push(v);
        i += 2;
      } else {
        const end = line.indexOf(',', i);
        cells.push(line.slice(i, end < 0 ? line.length : end));
        i = end < 0 ? line.length + 1 : end + 1;
      }
    }
    const row = {};
    fields.forEach((f, idx) => {
      const v = cells[idx] ?? '';
      row[f] = v === '-' ? '' : v;
    });
    rows.push(row);
  }
  return rows;
}

// tasks-axi shortens a long title to its first line plus a "... (truncated"
// marker; keep the first line and say it was cut.
function cleanTitle(raw) {
  const s = String(raw || '');
  const cut = s.indexOf('\n... (truncated');
  const title = (cut < 0 ? s : s.slice(0, cut)).replace(/\s+/g, ' ').trim();
  return { title, truncated: cut >= 0 };
}

function unquoteToon(v) {
  if (!v.startsWith('"') || !v.endsWith('"') || v.length < 2) return v;
  let out = '';
  for (let i = 1; i < v.length - 1; i += 1) {
    if (v[i] === '\\' && i + 1 < v.length - 1) {
      const c = v[i + 1];
      out += c === 'n' ? '\n' : c === 't' ? '\t' : c;
      i += 1;
    } else {
      out += v[i];
    }
  }
  return out;
}

// Reads the `  key: value` lines of one `tasks-axi show` record; a `-` reads
// as empty.
export function parseToonRecord(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^ {2}([a-z_]+): (.*)$/.exec(line);
    if (!m) continue;
    const v = unquoteToon(m[2]);
    out[m[1]] = v === '-' ? '' : v;
  }
  return out;
}

// The labelled lines of a backlog note's plain-fields block, which may sit
// anywhere in the body (a hold resolution block can come first). A label's
// first line wins; a body with none yields null.
const NOTE_FIELDS = {
  Summary: 'summary', 'Waiting on': 'waiting_on', Then: 'then', Choices: 'choices', 'May be done': 'may_be_done',
  'Moving to': 'moving_to', 'Duplicate of': 'duplicate_of', Updated: 'updated',
};
const NOTE_FIELD_RE = /^(Summary|Waiting on|Then|Choices|May be done|Moving to|Duplicate of|Updated):[ \t]*(.*\S)[ \t]*$/;
export function parseNoteFields(body) {
  const fields = {};
  for (const line of String(body || '').split('\n')) {
    const m = NOTE_FIELD_RE.exec(line.trim());
    if (!m) continue;
    const key = NOTE_FIELDS[m[1]];
    if (key in fields) continue;
    if (key === 'updated' && !/^\d{4}-\d{2}-\d{2}$/.test(m[2])) continue;
    fields[key] = m[2];
  }
  return Object.keys(fields).length ? fields : null;
}

function firstParagraph(body) {
  const plain = String(body || '').split('\n').filter((l) => !NOTE_FIELD_RE.test(l.trim())).join('\n');
  const para = plain.trim().split(/\n\s*\n/)[0] || '';
  const text = para.split('\n').filter((l) => !/^#+\s/.test(l) && !/^Captain hold [a-z]+:/.test(l.trim()))
    .join(' ').replace(/\s+/g, ' ').trim();
  return text || null;
}

const TICKET_RE = /\b(?!(?:SHA|ISO|UTF|RFC|AES|TLS|SSL|HTTP|CVE)-)[A-Z][A-Z0-9]{1,9}-\d{3,7}\b/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g;

// Splits a backlog note written as one long line into a short headline and the
// rest, and lifts a "(repo: name)" aside out as the project.
export function splitNote(full) {
  let text = String(full || '').replace(/\s+/g, ' ').trim();
  let project = null;
  const repo = /\s*\(repo: ([\w.-]+)\)/.exec(text);
  if (repo) {
    project = repo[1];
    text = (text.slice(0, repo.index) + text.slice(repo.index + repo[0].length)).trim();
  }
  if (text.length <= 100) return { headline: text, summary: null, project };
  let cut = -1;
  const sentence = /[.!?](\s)/g;
  let m;
  while ((m = sentence.exec(text))) {
    if (m.index >= 20) {
      cut = m.index + 1;
      break;
    }
  }
  if (cut < 0 || cut > 140) {
    const clause = text.slice(24, 120).search(/: | - |; |, /);
    cut = clause < 0 ? -1 : clause + 24;
  }
  if (cut < 0) {
    const space = text.lastIndexOf(' ', 100);
    return { headline: `${text.slice(0, space > 40 ? space : 100)}…`, summary: text, project };
  }
  const headline = text.slice(0, cut).replace(/[:;,.-]\s*$/, '').trim();
  const summary = text.slice(cut).replace(/^[\s:;,-]+/, '').trim();
  return { headline, summary: summary ? summary.charAt(0).toUpperCase() + summary.slice(1) : null, project };
}

// tasks-axi's markdown rows print a task's own links after its title; the
// page shows those as chips, so they come out of the text.
export function dropListedLinks(title, listed) {
  let t = String(title || '').trim();
  const tails = String(listed || '').split(',').map((p) => /^\w+:(\S+)$/.exec(p.trim())).filter(Boolean).map((m) => ` ${m[1]}`);
  for (let cut = true; cut;) {
    cut = false;
    for (const tail of tails) {
      if (t.endsWith(tail)) {
        t = t.slice(0, -tail.length).trimEnd();
        cut = true;
      }
    }
  }
  return t;
}

// Every link a backlog note carries: tasks-axi's kind:url links, URLs and
// ticket keys in its text, and absolute local paths.
export function noteLinks(listed, ...texts) {
  const out = [];
  const seen = new Set();
  const add = (l) => {
    const k = l.url || l.path || l.ticket;
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(l);
  };
  for (const part of String(listed || '').split(',')) {
    const m = /^(\w+):(.+)$/.exec(part.trim());
    if (!m) continue;
    if (/^https?:\/\/\S+$/.test(m[2])) add({ kind: m[1], url: m[2] });
    else if (m[2].startsWith('/')) add({ kind: m[1], path: m[2] });
  }
  for (const t of texts) {
    const s = String(t || '');
    for (const u of s.matchAll(URL_RE)) add({ kind: 'url', url: u[0] });
    for (const p of s.replace(URL_RE, ' ').matchAll(LOCAL_PATH_RE)) add({ kind: 'file', path: p[0] });
    for (const k of s.replace(URL_RE, ' ').matchAll(TICKET_RE)) add({ kind: 'ticket', ticket: k[0] });
  }
  return out;
}

// One `done` status line -> {at, text, pr, report}, or null. The at= stamp is
// epoch seconds or an ISO time; a line without one has no place in the feed.
export function parseDoneLine(line) {
  const m = /^done\b((?:\s*\[[^\]]*\])*)\s*:\s*(.*)$/.exec(String(line).trim());
  if (!m) return null;
  const stamp = /\[at=([^\]]+)\]/.exec(m[1]);
  if (!stamp) return null;
  const at = /^\d+$/.test(stamp[1]) ? new Date(Number(stamp[1]) * 1000) : new Date(stamp[1]);
  if (Number.isNaN(at.getTime())) return null;
  let text = m[2];
  let pr = null;
  let report = null;
  for (;;) {
    const t = /^\[(pr|report)=([^\]]+)\]\s*/.exec(text);
    if (!t) break;
    if (t[1] === 'pr') pr = t[2];
    else report = t[2];
    text = text.slice(t[0].length);
  }
  text = text.replace(/^corr=\S+\s+/, '').trim();
  if (text.length > 600) text = `${text.slice(0, 597).trimEnd()}...`;
  return { at: at.toISOString(), text, pr: pr && /^https?:\/\/\S+$/.test(pr) ? pr : null, report };
}

const SENTENCE_MAX = 240;

// A note's first sentence (at most SENTENCE_MAX characters) and the rest, or
// null when the note is that one sentence.
export function splitSentence(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  const end = /[.!?](?=\s|$)/.exec(t);
  let cut = end && end.index + 1 <= SENTENCE_MAX ? end.index + 1 : -1;
  if (cut < 0) {
    if (t.length <= SENTENCE_MAX) return { sentence: t, more: null };
    const space = t.lastIndexOf(' ', SENTENCE_MAX - 1);
    cut = space > 40 ? space : SENTENCE_MAX;
    return { sentence: `${t.slice(0, cut).trimEnd()}…`, more: t.slice(cut).trim() };
  }
  const more = t.slice(cut).trim();
  return { sentence: t.slice(0, cut), more: more || null };
}

// An absolute local path in ask text: at least two segments, not inside a URL,
// no trailing dot. bin/fm-dashboard-ui/app.js matches the same pattern, so the
// page only offers links this server will open.
const LOCAL_PATH_RE = /(?<![\w/.~:-])\/(?:[\w.@%+~-]+\/)+[\w.@%+~-]*[\w@%+~-]/g;

// Every local path written in an ask's own text, which bounds what POST
// /api/open may open for that ask.
export function askPaths(rec) {
  const texts = [rec.title, rec.context, rec.since, rec.command, ...(rec.steps || []), rec.next, rec.outcome];
  for (const o of rec.options || []) texts.push(o.label, o.detail);
  for (const it of rec.items || []) texts.push(it.label, it.path);
  const found = new Set();
  for (const t of texts) {
    if (typeof t === 'string') for (const m of t.matchAll(LOCAL_PATH_RE)) found.add(m[0]);
  }
  return [...found];
}

// The secondmate routes in data/secondmates.md (the secondmate-provisioning skill owns the line format).
export function parseSecondmates(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const id = line.match(/^- ([^\s]+)/)?.[1];
    if (!id) continue;
    const local = line.match(/\(home:\s*([^;)]*);\s*scope:\s*(.*);\s*projects:/);
    const remote = local ? null : line.match(/\(host:\s*([^;)]*);\s*root:\s*[^;)]*;\s*home:\s*([^;)]*);\s*scope:\s*(.*);\s*projects:/);
    if (local) out.push({ id, host: null, home: local[1].trim(), scope: local[2].trim() });
    else if (remote) out.push({ id, host: remote[1].trim(), home: remote[2].trim(), scope: remote[3].trim() });
  }
  return out;
}

const FLEET_STATES = { working: 'working', paused: 'waiting', parked: 'waiting', blocked: 'blocked', done: 'done', failed: 'failed' };
const FLEET_ORDER = ['blocked', 'working', 'waiting', 'done', 'failed'];
const epochIso = (s) => (Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null);

// One home's workers from its published summary: workers[] when the summary has it, else the
// bare endpoints[] of an older summary (no title or project, ids in `skip` left out).
export function fleetWorkers(sum, skip = new Set()) {
  const ends = new Map((Array.isArray(sum.endpoints) ? sum.endpoints : []).filter((e) => e && e.id).map((e) => [String(e.id), e.endpoint || null]));
  // A session that has closed: the summary names its endpoint absent or dead, or records none at
  // all. A summary that says nothing about the endpoint proves nothing, so the worker is not ended.
  const closed = (id, open) => {
    const ep = ends.get(id);
    if (ep) return ep.status !== 'alive' && (ep.status === 'absent' || ep.status === 'dead' || ep.exists === false || !ep.target);
    return ends.has(id) || open === undefined ? false : !(open && open.target);
  };
  const rows = Array.isArray(sum.workers)
    ? sum.workers.filter((w) => w && w.kind !== 'pr-merge').map((w) => {
      const raw = w.state || 'unknown';
      return {
        id: String(w.id),
        kind: w.kind === 'scout' ? 'scout' : 'ship',
        project: w.project ?? null,
        title: w.title || String(w.id),
        state: w.question ? 'blocked' : FLEET_STATES[raw] || 'waiting',
        detail: w.question || w.detail || (raw === 'unknown' ? 'State unknown' : ''),
        harness: w.harness ?? null,
        model: w.model ?? null,
        effort: w.effort ?? null,
        since: epochIso(w.since),
        last_event_at: epochIso(w.last_event_at),
        pr: w.pr ?? null,
        report: w.report === true,
        waiting_on: w.waiting_on ?? null,
        question: w.question ?? null,
        open: w.open && w.open.target ? { backend: w.open.backend ?? null, target: w.open.target } : null,
        unknown: raw === 'unknown',
        ended: !w.question && (raw === 'unknown' || raw === 'blocked') && closed(String(w.id), w.open),
        idle: Boolean(w.activity && w.activity.state === 'idle'),
        stage: typeof w.stage === 'string' ? w.stage : null,
        active_at: epochIso(w.active_at),
        notes: Array.isArray(w.notes) ? w.notes.slice(0, 3).map((n) => ({ state: n.state || '', note: n.note || '', at: epochIso(n.at) })) : [],
      };
    })
    : (Array.isArray(sum.endpoints) ? sum.endpoints : []).filter((e) => e && e.id && !skip.has(e.id) && e.kind !== 'pr-merge').map((e) => ({
      id: String(e.id), kind: 'ship', project: null, title: String(e.id), state: FLEET_STATES[e.state] || 'waiting',
      detail: e.state === 'unknown' || !e.state ? 'State unknown' : '', harness: null, model: null, effort: null, since: null,
      last_event_at: null, pr: null, report: false, waiting_on: null, question: null,
      open: e.endpoint && e.endpoint.target ? { backend: e.endpoint.backend ?? null, target: e.endpoint.target } : null,
      unknown: e.state === 'unknown' || !e.state, ended: (e.state === 'unknown' || !e.state || e.state === 'blocked') && closed(String(e.id), undefined),
      idle: false, stage: null, active_at: null, notes: [],
    }));
  return rows.sort((a, b) => FLEET_ORDER.indexOf(a.state) - FLEET_ORDER.indexOf(b.state)
    || String(a.since || '').localeCompare(String(b.since || '')) || a.id.localeCompare(b.id));
}

export const TANGLED = 'Tangled in the rigging: Firstmate is untangling it.';
const tangledBy = (who) => (who && who !== 'Firstmate' ? `Tangled in the rigging: ${who} is untangling it.` : TANGLED);

// A stuck or exited worker needs the captain only when an open dashboard question names its task,
// and then carries that question's id; any other stuck worker is its home's own work (Firstmate's
// here, or the second mate's that runs it). One whose session has closed is ended, not stuck.
export function captainsOrOurs(w, asked, who = 'Firstmate') {
  const ask = asked.get(w.id);
  if (ask && (w.ended || w.state === 'blocked')) return { ...w, state: 'blocked', ended: false, ask };
  if (w.state !== 'blocked') return w;
  if (w.ended) return { ...w, state: 'waiting', stuck: w.detail || null };
  return { ...w, state: 'working', tangled: true, stuck: w.detail || null, detail: tangledBy(who) };
}

export function fleetCounts(homes, nowMs = Date.now()) {
  const c = { homes: homes.length, workers: 0, working: 0, running: 0, waiting: 0, blocked: 0, done: 0, failed: 0, ended: 0, idle_homes: 0, unreachable: 0 };
  for (const h of homes) {
    if (!h.reachable) c.unreachable += 1;
    if (!h.workers.some((w) => !w.ended && (w.state === 'working' || w.state === 'blocked' || w.state === 'waiting'))) c.idle_homes += 1;
    for (const w of h.workers) {
      c.workers += 1;
      if (w.ended) c.ended += 1;
      else c[w.state] += 1;
      if (FmOrder.isRunning(w, nowMs)) c.running += 1;
    }
  }
  return c;
}

const PR_LIVE = new Set(['working', 'waiting', 'blocked']);

// Why one of the captain's open PRs needs them, or null while a live worker is on it, it is in a
// merge queue, or nothing about it waits on the captain.
export function prNeed(p, live) {
  if (live || ['merged', 'closed', 'queue'].includes(p.stage)) return null;
  const draft = p.stage === 'draft';
  const failing = p.failing_checks || [];
  if (p.checks === 'fail' && !draft) {
    const what = failing.length ? `check "${failing[0]}"${failing.length > 1 ? ` and ${failing.length - 1} more` : ''}` : 'checks';
    return { level: 'bad', text: `${what} failing; nobody is on it` };
  }
  if (p.stage === 'changes') return { level: 'warn', text: `${(p.changes_requested_by || [])[0] || 'a reviewer'} asked for changes; nobody is on it` };
  if (p.stage === 'approved') return { level: 'warn', text: 'approved; ready for your merge call' };
  if (p.sync === 'conflict' && !draft) return { level: 'warn', text: `conflicts with ${p.base || 'its base'}; nobody is on it` };
  if (p.reply_needed > 0 && !draft) return { level: 'warn', text: `${p.reply_needed} comment${p.reply_needed === 1 ? '' : 's'} waiting on your reply` };
  return null;
}

const prRef = (url) => {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(String(url || ''));
  return m ? { repo: m[1], number: Number(m[2]), ref: `${m[1]}#${m[2]}` } : null;
};

// The prs block from one bin/fm-prs.sh read, joined to the fleet so a PR a live worker owns is not
// flagged; `mine` are the captain's open PRs, `asked` the ones others asked them to review.
export function prsBlock(read, fl, merged, { dismissals = {}, sent = {} } = {}) {
  const byUrl = new Map();
  const byId = new Map();
  for (const hm of fl.homes) {
    for (const w of hm.workers) {
      const who = { id: w.id, home: hm.id, label: hm.kind === 'main' ? 'Firstmate' : hm.label, state: w.state, live: PR_LIVE.has(w.state) };
      if (!byId.has(w.id)) byId.set(w.id, who);
      if (w.pr && (!byUrl.has(w.pr) || who.live)) byUrl.set(w.pr, who);
    }
  }
  const row = (p) => {
    const w = byUrl.get(p.url) || (p.owner && byId.get(p.owner)) || null;
    const dk = dismissals[p.url] ? p.url : `repo:${String(p.repo || '').toLowerCase()}`;
    const d = dismissals[dk] ? { key: dk, ...dismissals[dk] } : null;
    const live = Boolean(w && w.live);
    const sources = p.sources || [];
    return {
      url: p.url, repo: p.repo, number: p.number, ref: `${p.repo}#${p.number}`, title: p.title, author: p.author, draft: Boolean(p.draft),
      stage: p.stage || (p.draft ? 'draft' : 'review'), age_days: p.age_days ?? null, checks: p.checks, failing_checks: p.failing_checks || [],
      sync: p.sync, review: p.review, requested: (p.requested || []).map((r) => r.login), changes_requested_by: p.changes_requested_by || [],
      threads_open: p.threads_open || 0, reply_needed: p.reply_needed || 0, merge_queue: p.merge_queue || null, base: p.base || null,
      why: p.why || null, owner: p.owner || null, worker: w ? { id: w.id, home: w.home, label: w.label, state: w.state } : null, live,
      need: !d && sources.includes('mine') ? prNeed(p, live) : null,
      dismissed: d ? { key: d.key, reason: d.reason, scope: d.scope, at: d.at } : null,
      with_firstmate: sent[p.url] || null,
    };
  };
  const prs = read.prs || [];
  return {
    status: read.status, error: read.error || null, checked_at: read.at ? new Date(read.at).toISOString() : null,
    read_at: read.ok_at ? new Date(read.ok_at).toISOString() : null,
    refresh_s: PRS_TTL_MS / 1000, capped: read.capped || [],
    mine: prs.filter((p) => (p.sources || []).includes('mine')).map(row),
    asked: prs.filter((p) => (p.sources || []).includes('review') && !(p.sources || []).includes('mine')).map(row),
    dismissed: Object.entries(dismissals).map(([key, v]) => ({ key, scope: v.scope, reason: v.reason, at: v.at, repo: v.repo || null, url: v.url || null })),
    merged_today: merged,
  };
}

// A ship's PR moves its stage on: from PR open, one in review, changes, approved or a merge queue
// is in review, and from any step a merged one has landed.
export function prStage(w, open, mergedUrls) {
  if (!w.pr || w.kind === 'scout' || w.stage === 'landed') return w.stage;
  if (mergedUrls.has(w.pr)) return 'landed';
  const p = open.get(w.pr);
  return w.stage === 'pr' && p && ['review', 'changes', 'approved', 'queue'].includes(p.stage) ? 'review' : w.stage;
}

export function createDashboard({ env = process.env, now = () => new Date() } = {}) {
  const dirs = homeDirs(env);
  const dataDir = env.FM_DATA_OVERRIDE || path.join(dirs.home, 'data');
  const workFile = path.join(dirs.state, 'dashboard', 'work.json');
  const dismissFile = path.join(dataDir, 'dashboard', 'pr-dismissals.json');
  const repliesDir = path.join(dirs.state, 'inbox', '.replies');
  let backlogCache = { at: 0, sig: '', value: null };
  let github = { at: 0, status: 'pending', items: [], running: false, error: null };
  let drafts = { at: 0, status: 'off', prs: [], running: false, error: null };
  // The last good PR read, kept in state/dashboard/prs-cache.json so a restart shows what was known,
  // with its true checked-at time, until the next read lands, instead of blanking the PR pane and the
  // header's PR counters and bringing them back a minute later.
  const prsCacheFile = path.join(dirs.state, 'dashboard', 'prs-cache.json');
  let prRead = { at: 0, status: 'pending', prs: [], capped: [], running: false, error: null, force: false };
  try {
    const c = JSON.parse(fs.readFileSync(prsCacheFile, 'utf8'));
    if (Number.isFinite(c.at) && c.at > 0 && Array.isArray(c.prs)) prRead = { ...prRead, at: c.at, ok_at: c.at, status: 'ok', prs: c.prs, capped: Array.isArray(c.capped) ? c.capped : [], force: true };
  } catch {
    // no earlier read
  }
  const statusPrs = { files: new Map(), seen: new Set(), primed: false };
  const nudgeFile = path.join(dirs.state, 'dashboard', 'signoff-nudges.json');
  const uiDir = path.join(dirs.root, 'bin', 'fm-dashboard-ui');
  const runDir = path.join(dirs.state, 'dashboard');
  const handledDir = path.join(dirs.state, 'inbox', 'handled');
  const viewFile = path.join(dirs.state, 'captain-view.json');
  let port = 0;
  let snapshotJson = '';
  let summaryJson = '';
  let signature = '';
  let summarySignature = '';
  let debounce = null;
  const clients = new Set();
  const lastStatus = new Map();
  const alertedWake = new Set();
  let primed = false;
  const cacheDir = env.FM_SNAPSHOT_CACHE_DIR || path.join(dirs.state, 'secondmate-summary-cache');
  const matesFile = path.join(dataDir, 'secondmates.md');
  let fleetFiles = [];

  function readSummary(file) {
    try {
      const st = fs.statSync(file);
      if (st.size > SUMMARY_MAX_BYTES) return { error: 'its summary is too large to read' };
      const sum = JSON.parse(fs.readFileSync(file, 'utf8'));
      const at = Date.parse(sum && sum.generated);
      if (!Number.isFinite(at)) return { error: 'its summary cannot be read' };
      return { sum, at };
    } catch (err) {
      return { error: err.code === 'ENOENT' ? 'it has not published a summary yet' : 'its summary cannot be read' };
    }
  }

  // One home of the fleet from its published summary. A summary that cannot be read, or one older
  // than FLEET_STALE_MS, marks the home unreachable with a plain reason; its last workers still show.
  // An idle mate does not republish, so an old summary from a mate the parent last saw alive stays
  // reachable, and one the parent saw down says so.
  function fleetHome(base, file, source, skip, alive = 'unknown') {
    const got = readSummary(file);
    const t = now().getTime();
    const home = { ...base, source, reachable: false, observed_at: null, reason: null, workers: [] };
    if (alive === 'dead' || alive === 'absent') {
      return { ...home, observed_at: got.error ? null : new Date(got.at).toISOString(), workers: got.error ? [] : fleetWorkers(got.sum, skip), reason: `${base.label} is not answering: its session is not running.` };
    }
    if (got.error) return { ...home, reason: `${base.label} is not answering: ${got.error}.` };
    const mins = Math.max(0, Math.round((t - got.at) / 60000));
    home.observed_at = new Date(got.at).toISOString();
    home.workers = fleetWorkers(got.sum, skip);
    if (t - got.at <= FLEET_STALE_MS || alive === 'alive') return { ...home, reachable: true };
    home.reason = source === 'remote-ledger-cache'
      ? `${base.label}'s host did not answer; showing what it last published ${mins} min ago.`
      : `${base.label} has not published a summary for ${mins} min; showing its last one.`;
    return home;
  }

  // The fleet: this home, then every registered secondmate, read only from the summaries each home
  // publishes (a remote one from the cached copy the fleet snapshot keeps).
  function fleet() {
    let mates = [];
    try {
      mates = parseSecondmates(fs.readFileSync(matesFile, 'utf8'));
    } catch {
      // no secondmates registered
    }
    const mainFile = path.join(dirs.state, 'home-summary.json');
    const mainSum = readSummary(mainFile).sum;
    const opens = new Map((Array.isArray(mainSum?.open) ? mainSum.open : []).filter((o) => o && o.id).map((o) => [o.id, o]));
    const liveness = new Map((Array.isArray(mainSum?.endpoints) ? mainSum.endpoints : [])
      .filter((e) => e && e.id && e.endpoint).map((e) => [e.id, e.endpoint.status || 'unknown']));
    const files = [mainFile, matesFile];
    const homes = [fleetHome({ id: 'main', label: 'Firstmate', kind: 'main', parent: null, scope: null, open: null }, mainFile, 'live', new Set(mates.map((m) => m.id)))];
    for (const m of mates) {
      const o = opens.get(m.id);
      const base = { id: m.id, label: m.id, kind: 'secondmate', parent: 'main', scope: m.scope || null, open: o && o.target ? { backend: o.backend ?? null, target: o.target } : null };
      let file = path.join(m.home, 'state', 'home-summary.json');
      if (m.host) {
        const key = createHash('sha256').update(`${m.id}\n${m.host}\n${m.home}\n`).digest('hex');
        file = path.join(cacheDir, `${key}.json`);
      }
      files.push(file);
      homes.push(fleetHome(base, file, m.host ? 'remote-ledger-cache' : 'local-ledger', new Set(), m.host ? 'unknown' : liveness.get(m.id)));
    }
    fleetFiles = files;
    const asked = new Map(listAsks(dirs.asks).filter((r) => r.status === 'open' && r.task && r.kind !== 'wait').map((r) => [r.task, r.id]));
    for (const hm of homes) hm.workers = hm.workers.map((w) => captainsOrOurs(w, asked, hm.label));
    return { counts: fleetCounts(homes, now().getTime()), homes };
  }

  function viewCards() {
    try {
      return JSON.parse(fs.readFileSync(viewFile, 'utf8')).cards || [];
    } catch {
      return [];
    }
  }

  function cardLinks(c) {
    return (Array.isArray(c.links) ? c.links : [])
      .filter((l) => l && /^https?:\/\/\S+$/.test(String(l.url || '')))
      .map((l) => ({ label: String(l.label || l.url), url: String(l.url) }));
  }

  const holdId = (key) => String(key || '').replace(/^\(main\)\//, '');

  function waitingHolds() {
    return viewCards()
      .filter((c) => c.state === 'waiting-on')
      .map((c) => ({
        id: holdId(c.key), key: c.key, title: c.title, waiting_on: c.waiting_on, detail: c.reason, asked: c.asked, links: cardLinks(c),
      }));
  }

  function backlogSignature() {
    const st = fs.statSync(path.join(dataDir, 'backlog.md'), { throwIfNoEntry: false });
    const view = fs.statSync(viewFile, { throwIfNoEntry: false });
    return `${st ? st.mtimeMs : 0}:${view ? view.mtimeMs : 0}`;
  }

  // One task's untruncated title and body, cached until the backlog changes.
  const fullCache = new Map();
  function fullTask(id, sig) {
    const hit = fullCache.get(id);
    if (hit && hit.sig === sig) return hit.value;
    const run = spawnSync(path.join(dirs.root, 'bin', 'fm-tasks-axi.sh'), ['show', id, '--full'],
      { env, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    const rec = run.error || run.status !== 0 ? null : parseToonRecord(run.stdout);
    const value = rec && rec.title ? { title: rec.title, body: rec.body || '' } : null;
    fullCache.set(id, { sig, value });
    return value;
  }

  // Rows for the Backlog tab: this home's in-flight, held and queued items,
  // plus captain-held cards other homes publish into captain-view.json.
  function readBacklog(force = false) {
    const t = Date.now();
    const sig = backlogSignature();
    if (!force && backlogCache.value && sig === backlogCache.sig && t - backlogCache.at < BACKLOG_TTL_MS) {
      return backlogCache.value;
    }
    const run = spawnSync(path.join(dirs.root, 'bin', 'fm-tasks-axi.sh'),
      ['list', '--fields', 'closed,hold_kind,hold_until,hold_reason,blocked_by,links,created,body', '--limit', '1000'],
      { env, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    let value;
    if (run.error || run.status !== 0) {
      const why = String(run.stderr || '').trim().split('\n').filter(Boolean).slice(-1)[0]
        || (run.error ? run.error.message : `exit ${run.status}`);
      value = { available: false, error: why, items: [], done: [] };
    } else {
      const items = [];
      const done = [];
      const since = new Date(now().getTime() - DONE_DAYS * DAY_MS).toISOString().slice(0, 10);
      const rows = parseToonTable(run.stdout);
      for (const r of rows) {
        const cut = cleanTitle(r.title);
        r.full = dropListedLinks(cut.title, r.links);
        r.truncated = cut.truncated;
        const shown = r.state !== 'done' || (r.closed && r.closed >= since);
        if (shown && (cut.truncated || /\n\.\.\. \(truncated/.test(r.body || ''))) {
          const full = fullTask(r.id, sig);
          if (full) {
            r.full = dropListedLinks(full.title.replace(/\s+/g, ' ').trim(), r.links) || r.full;
            r.body = full.body;
            r.truncated = false;
          }
        }
      }
      const titles = new Map(rows.map((r) => [r.id, r.full]));
      const waitingOn = new Map(viewCards().filter((c) => c.state === 'waiting-on' && c.waiting_on)
        .map((c) => [holdId(c.key), c.waiting_on]));
      const written = new Map(viewCards().filter((c) => Array.isArray(c.options) && c.options.length)
        .map((c) => [holdId(c.key), c.options.length]));
      for (const r of rows) {
        const { full: title, truncated, body } = r;
        const { headline, summary, project } = splitNote(title);
        const links = noteLinks(r.links, title, body);
        const fields = parseNoteFields(body);
        if (r.state === 'done') {
          if (r.closed) done.push({ id: r.id, title, headline, closed: r.closed, links });
          continue;
        }
        const blockers = String(r.blocked_by || '').split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
        let waiting = null;
        const reason = r.hold_reason ? cleanTitle(r.hold_reason).title : null;
        if (r.hold_kind === 'captain' && waitingOn.has(r.id)) waiting = { kind: 'person', who: waitingOn.get(r.id), text: reason };
        else if (r.hold_kind === 'captain') waiting = { kind: 'captain', text: reason };
        else if (r.hold_until) waiting = { kind: 'date', until: r.hold_until, text: r.hold_reason ? cleanTitle(r.hold_reason).title : null };
        else if (blockers.length) {
          waiting = { kind: 'work', items: blockers.map((id) => ({ id, title: titles.has(id) ? splitNote(titles.get(id)).headline : null })) };
        } else if (r.hold_kind) waiting = { kind: 'other', text: r.hold_reason ? cleanTitle(r.hold_reason).title : null };
        items.push({
          id: r.id,
          state: r.state,
          kind: r.kind || null,
          repo: r.repo || null,
          title,
          truncated,
          headline,
          summary: (fields && fields.summary) || firstParagraph(body) || summary,
          fields,
          project: r.repo || project,
          owner: null,
          hold_kind: r.hold_kind || null,
          hold_reason: r.hold_reason ? cleanTitle(r.hold_reason).title : null,
          hold_until: r.hold_until || null,
          blocked_by: blockers,
          waiting_on: waiting,
          question: r.hold_kind === 'captain' && written.has(r.id) ? { options: written.get(r.id) } : null,
          created: r.created || null,
          links,
        });
      }
      const ids = new Set(items.map((i) => i.id));
      for (const c of viewCards()) {
        if (c.state !== 'needs-you' && c.state !== 'dated') continue;
        const key = String(c.key || '');
        const slash = key.indexOf('/');
        const owner = slash > 0 ? key.slice(0, slash) : null;
        const id = slash > 0 ? key.slice(slash + 1) : key;
        if (!id || ids.has(id)) continue;
        ids.add(id);
        const title = String(c.title || id).replace(/\s+/g, ' ').trim();
        const { headline, summary, project } = splitNote(title);
        const until = c.state === 'dated' ? (c.until || null) : null;
        items.push({
          id,
          state: 'held',
          kind: null,
          repo: null,
          title,
          truncated: false,
          headline,
          summary,
          fields: null,
          project,
          owner: owner === '(main)' ? null : owner,
          hold_kind: until ? null : 'captain',
          hold_reason: c.reason || null,
          hold_until: until,
          blocked_by: [],
          waiting_on: until ? { kind: 'date', until, text: c.reason || null } : { kind: 'captain', text: c.reason || null },
          question: Array.isArray(c.options) && c.options.length ? { options: c.options.length } : null,
          created: c.asked || null,
          links: [...cardLinks(c).map((l) => ({ kind: 'url', ...l })), ...noteLinks('', c.reason).filter((l) => !l.url)],
        });
      }
      value = { available: true, error: null, items, done };
    }
    backlogCache = { at: t, sig, value };
    return value;
  }

  function readWork() {
    try {
      const v = JSON.parse(fs.readFileSync(workFile, 'utf8'));
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }

  function noteHandled(id) {
    return Boolean(id) && /^[A-Za-z0-9._-]+$/.test(id) && fs.existsSync(path.join(handledDir, `${id}.note`));
  }

  function noteReply(id) {
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
    try {
      const text = fs.readFileSync(path.join(repliesDir, id), 'utf8');
      const cut = text.indexOf('\n--\n');
      return cut < 0 ? null : text.slice(cut + 4).trim() || null;
    } catch {
      return null;
    }
  }

  function githubSetting() {
    const v = env.FM_DASHBOARD_GITHUB || readSetting(dirs.config, 'dashboard-github');
    return v === 'off' ? 'off' : 'on';
  }

  // Refreshes the merged-PR cache in the background; a snapshot never waits on it.
  function refreshGithub() {
    if (githubSetting() === 'off') {
      github = { at: 0, status: 'off', items: [], running: false, error: null };
      return;
    }
    if (github.running || (github.at && Date.now() - github.at < GITHUB_TTL_MS)) return;
    github.running = true;
    const since = new Date(now().getTime() - DONE_DAYS * DAY_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
    let out = '';
    let err = '';
    const finish = (status, items, error) => {
      github = { at: Date.now(), status, items, running: false, error };
      schedule();
    };
    let child;
    try {
      child = spawn('gh', ['search', 'prs', '--author', '@me', '--merged', `merged:>=${since}`,
        '--json', 'repository,number,title,url,closedAt', '--limit', '100'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish('error', [], e.message);
      return;
    }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish('error', [], e.message));
    child.on('close', (code) => {
      if (!github.running) return;
      try {
        if (code !== 0) throw new Error(err.trim().split('\n').slice(-1)[0] || `gh exit ${code}`);
        finish('ok', JSON.parse(out).map((pr) => ({
          at: new Date(pr.closedAt).toISOString(),
          source: 'github',
          tag: 'merged',
          title: `${pr.repository.name} ${pr.number}: ${pr.title}`,
          url: pr.url,
        })), null);
      } catch (e) {
        finish('error', [], e.message);
      }
    });
  }

  function draftsSetting() {
    const v = env.FM_DASHBOARD_DRAFT_PRS || readSetting(dirs.config, 'dashboard-draft-prs');
    return v === 'on' && githubSetting() !== 'off' ? 'on' : 'off';
  }

  function draftsIgnored() {
    const out = new Set();
    try {
      for (const raw of fs.readFileSync(path.join(dirs.config, 'dashboard-draft-prs-ignore'), 'utf8').split('\n')) {
        const line = raw.replace(/#.*/, '').trim().toLowerCase();
        if (line) out.add(line);
      }
    } catch {
      // absent: nothing ignored
    }
    return out;
  }

  // Groups drafts into stacks: a PR whose base branch is another's head branch in the same
  // repo comes after it. Each stack lists its PRs in merge order; unrelated drafts stand alone.
  function draftStacks(prs) {
    const byHead = new Map(prs.map((p) => [`${p.repo}|${p.head_ref}`, p]));
    const kids = new Map();
    const roots = [];
    for (const p of prs) {
      const parent = byHead.get(`${p.repo}|${p.base}`);
      if (parent && parent !== p) kids.set(parent.url, [...(kids.get(parent.url) || []), p]);
      else roots.push(p);
    }
    const walk = (p, seen) => {
      if (seen.has(p.url)) return [];
      seen.add(p.url);
      return [p, ...(kids.get(p.url) || []).sort((a, b) => a.number - b.number).flatMap((c) => walk(c, seen))];
    };
    return roots.sort((a, b) => a.number - b.number).map((r) => walk(r, new Set()));
  }

  const draftItem = (p) => ({ label: p.title, url: p.url, repo: p.repo, number: p.number, head: p.head });

  // Upserts one sign-off ask per stack of drafts and closes the ones whose PRs are no longer drafts.
  function syncDraftRecords(open) {
    const ignore = draftsIgnored();
    const wanted = open.filter((p) => p.draft && !ignore.has(p.repo.toLowerCase()));
    const { open: recs, isCovered, filed: filedBy } = signoffCoverage(listAsks(dirs.asks).filter((r) => r.kind === 'signoff'));
    const filed = filedBy('github-drafts');
    const mine = recs.filter((r) => r.source === 'github-drafts');
    const used = new Set();
    const t = now();
    for (const stack of draftStacks(wanted.filter((p) => !filed.has(p.url) && !isCovered(p.url, p.head)))) {
      const urls = new Set(stack.map((p) => p.url));
      const ref = `${stack[0].repo}#${stack[0].number}`;
      const rec = mine.find((r) => !used.has(r.id) && r.source_ref === ref)
        || mine.find((r) => !used.has(r.id) && (r.items || []).some((i) => urls.has(i.url)));
      const fields = {
        title: stack.length > 1 ? `${stack[0].title} (and ${stack.length - 1} more)` : stack[0].title,
        context: stack.length > 1 ? 'Merge order: each PR is based on the one before it.' : null,
        items: stack.map(draftItem),
        source_ref: ref,
      };
      if (!rec) {
        addAsk(dirs.asks, { kind: 'signoff', subject: 'pr', source: 'github-drafts', ...fields }, t);
        continue;
      }
      used.add(rec.id);
      const sig = (f) => JSON.stringify([f.title, f.context, f.source_ref, f.items.map((i) => [i.label, i.url, i.head || null])]);
      if (sig(fields) === sig({ ...rec, context: rec.context })) continue;
      mutateAsk(dirs.asks, rec.id, (cur) => {
        const answers = new Map((cur.items || []).map((i) => [i.url, i.answer]));
        applyFields(cur, fields, t);
        for (const i of cur.items) i.answer = answers.get(i.url) || null;
        if (cur.status !== 'open' && cur.items.some((i) => !i.answer)) {
          cur.status = 'open';
          cur.answer = null;
          cur.until = null;
        }
        return cur;
      }, t);
    }
    const stillDraft = new Set(wanted.map((p) => p.url));
    for (const r of mine) {
      if (used.has(r.id) || (r.items || []).some((i) => stillDraft.has(i.url) && !filed.has(i.url))) continue;
      closeAsk(dirs.asks, r.id, (r.items || []).some((i) => filed.has(i.url)) ? 'Firstmate filed its own sign-off for these.' : 'Out of draft on GitHub.', t);
    }
  }

  function closeDraftRecords(all, why) {
    for (const r of all) {
      if (r.kind === 'signoff' && r.source === 'github-drafts' && r.status !== 'closed') closeAsk(dirs.asks, r.id, why, now());
    }
  }

  // A worker reporting a PR it has not been seen with forces the next PR read, so a new PR shows
  // within one refresh rather than waiting out PRS_TTL_MS. Only status files that changed are read.
  function watchStatusPrs() {
    let names = [];
    try {
      names = fs.readdirSync(dirs.state).filter((n) => n.endsWith('.status'));
    } catch {
      return;
    }
    let fresh = false;
    for (const name of names) {
      const file = path.join(dirs.state, name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (statusPrs.files.get(name) === st.mtimeMs) continue;
      statusPrs.files.set(name, st.mtimeMs);
      let text = '';
      try {
        const len = Math.min(st.size, STATUS_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(file, 'r');
        try {
          fs.readSync(fd, buf, 0, len, st.size - len);
        } finally {
          fs.closeSync(fd);
        }
        text = buf.toString('utf8');
      } catch {
        continue;
      }
      for (const m of text.matchAll(/(?:^|\s)pr=(https?:\/\/\S+)/g)) {
        if (statusPrs.seen.has(m[1])) continue;
        statusPrs.seen.add(m[1]);
        if (statusPrs.primed) fresh = true;
      }
    }
    statusPrs.primed = true;
    if (fresh) prRead.force = true;
  }

  // Reads the captain's open PRs and the reviews asked of them through one bin/fm-prs.sh mine review
  // run on a PRS_TTL_MS cache. The same read feeds the opt-in draft sign-offs. A failed read keeps
  // what was known and touches no record.
  function refreshPrs(all) {
    if (githubSetting() === 'off') {
      prRead = { at: 0, status: 'off', prs: [], capped: [], running: false, error: null, force: false };
    }
    if (draftsSetting() === 'off') {
      if (drafts.status !== 'off') drafts = { at: 0, status: 'off', prs: [], running: false, error: null };
      closeDraftRecords(all, 'The GitHub draft source was turned off.');
    }
    if (githubSetting() === 'off') return;
    watchStatusPrs();
    if (prRead.running || (prRead.at && !prRead.force && Date.now() - prRead.at < PRS_TTL_MS)) return;
    prRead = { ...prRead, status: prRead.status === 'off' ? 'pending' : prRead.status, running: true, force: false };
    let out = '';
    let err = '';
    const finish = (status, doc, error) => {
      const at = Date.now();
      prRead = { ...prRead, at, ok_at: status === 'ok' ? at : prRead.ok_at, status, prs: status === 'ok' ? doc.prs : prRead.prs, capped: status === 'ok' ? doc.capped || [] : prRead.capped, running: false, error };
      if (status === 'ok' && !(doc.capped || []).length) pruneDismissals(new Set(doc.prs.map((p) => p.url)));
      if (status === 'ok') {
        try {
          fs.mkdirSync(path.dirname(prsCacheFile), { recursive: true });
          const tmp = `${prsCacheFile}.tmp.${process.pid}`;
          fs.writeFileSync(tmp, `${JSON.stringify({ at, prs: doc.prs, capped: doc.capped || [] })}\n`, { mode: 0o600 });
          fs.renameSync(tmp, prsCacheFile);
        } catch (err) {
          process.stderr.write(`fm-dashboard: PR read cache write failed: ${err.message}\n`);
        }
      }
      if (status === 'ok' && draftsSetting() === 'on') {
        const mine = doc.prs.filter((p) => (p.sources || []).includes('mine')).map((p) => ({
          repo: p.repo, number: p.number, title: p.title, url: p.url, draft: Boolean(p.draft), base: p.base, head_ref: p.head_ref, head: p.head || null,
          checks: p.checks, failing_checks: p.failing_checks || [], sync: p.sync, review: p.review,
          comments: p.reply_needed || 0, commenters: p.commenters || [],
        }));
        drafts = { at, status: 'ok', prs: mine, running: false, error: null };
        try {
          syncDraftRecords(mine);
        } catch (e) {
          drafts.error = e.message;
        }
      } else if (status !== 'ok' && draftsSetting() === 'on') {
        drafts = { ...drafts, at, status: 'error', running: false, error };
      }
      schedule();
    };
    let child;
    try {
      child = spawn(path.join(dirs.root, 'bin', 'fm-prs.sh'), ['mine', 'review', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
    } catch (e) {
      finish('error', null, e.message);
      return;
    }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish('error', null, e.message));
    child.on('close', (code) => {
      if (!prRead.running) return;
      try {
        const lines = err.trim().split('\n').filter((l) => l && !/more than \d+ PRs; showing/.test(l));
        if (code !== 0) throw new Error(lines.slice(-1)[0] || `fm-prs exit ${code}`);
        const doc = JSON.parse(out);
        if (!Array.isArray(doc.prs)) throw new Error('fm-prs printed no PR list');
        finish('ok', doc, null);
      } catch (e) {
        finish('error', null, e.message);
      }
    });
  }

  // Live facts for a sign-off's PR items, from the cache; never stored in the record.
  function liveOverlay(rec) {
    if (!(rec.items || []).length || !drafts.prs.length) return rec;
    const byUrl = new Map(drafts.prs.map((p) => [p.url, p]));
    const items = rec.items.map((it) => {
      const p = it.url && byUrl.get(it.url);
      return p ? {
        ...it,
        live: {
          checks: p.checks, failing: p.failing_checks, sync: p.sync, approval: p.review === 'approved' ? 'approved' : null,
          comments: p.comments, commenter: p.commenters[0] || null,
        },
      } : it;
    });
    return { ...rec, items, ...(rec.source === 'github-drafts' && drafts.at ? { checked_at: new Date(drafts.at).toISOString() } : {}) };
  }

  function statusDone(since) {
    const out = [];
    let names = [];
    try {
      names = fs.readdirSync(dirs.state).filter((n) => n.endsWith('.status'));
    } catch {
      return out;
    }
    for (const name of names) {
      const file = path.join(dirs.state, name);
      let text = '';
      try {
        const st = fs.statSync(file);
        if (st.mtimeMs < since.getTime()) continue;
        const len = Math.min(st.size, STATUS_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(file, 'r');
        try {
          fs.readSync(fd, buf, 0, len, st.size - len);
        } finally {
          fs.closeSync(fd);
        }
        text = buf.toString('utf8');
      } catch {
        continue;
      }
      const who = name.slice(0, -'.status'.length);
      for (const line of text.split('\n')) {
        const d = parseDoneLine(line);
        if (!d || new Date(d.at) < since) continue;
        out.push({ at: d.at, source: 'report', tag: 'done', title: d.text, ...splitSentence(d.text), url: d.pr, report: d.report, who });
      }
    }
    return out;
  }

  function doneFeed(asksAll, backlog) {
    const since = new Date(now().getTime() - DONE_DAYS * DAY_MS);
    const items = [];
    const seenAsk = new Set();
    const closed = asksAll
      .filter((r) => r.status === 'closed' && r.closed_at && new Date(r.closed_at) >= since && !/^\s*\[TEST\]/i.test(r.title))
      .sort((a, b) => String(b.closed_at).localeCompare(String(a.closed_at)));
    for (const r of closed) {
      const repeat = `${new Date(r.closed_at).toDateString()}|${r.title.trim().toLowerCase()}`;
      if (seenAsk.has(repeat)) continue;
      seenAsk.add(repeat);
      const a = r.answer;
      items.push({
        at: r.closed_at, source: 'ask', tag: 'closed', title: `${r.id} ${r.title}`, detail: r.outcome || null,
        url: (r.links && r.links[0] && r.links[0].url) || null, ask: r.id, links: r.links || [],
        answer: a ? { via: a.via, action: a.action, choice: a.choice || null, ...(a.choices ? { choices: a.choices } : {}), note: a.note || null, at: a.at || null } : null,
      });
    }
    // A held item an ask settled is the captain's decision, which the page
    // already shows with that ask, not a finished job.
    const decided = new Set(asksAll.filter((r) => r.task).map((r) => r.task));
    for (const b of backlog.done || []) {
      const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b.closed);
      if (!day || decided.has(b.id)) continue;
      // Backlog Done carries only a date; noon local keeps it inside that day.
      const at = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12, 0, 0, 0);
      if (at < since) continue;
      const first = (b.links || []).find((l) => l.url);
      items.push({
        at: at.toISOString(), day_only: true, source: 'backlog', tag: 'done', title: b.title, headline: b.headline,
        task: b.id, url: first ? first.url : null, links: b.links || [],
      });
    }
    items.push(...statusDone(since));
    items.push(...github.items.filter((g) => new Date(g.at) >= since));
    return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  // The newest check or stop request for one wait, from this wait's own lifetime.
  // `checked` says whether a check led to a fresh read: true once checked_at moves
  // past the request, null when the wait has no checked_at to compare.
  function waitRequest(work, id, since, checkedAt) {
    let best = null;
    for (const verb of WAIT_VERBS) {
      const rec = work[`${verb}:${id}`];
      if (!rec || !rec.at || (since && rec.at < since)) continue;
      if (!best || rec.at > best.at) best = { ...rec, verb };
    }
    if (!best) return null;
    return {
      ...best,
      acknowledged: noteHandled(best.note_id),
      reply: noteReply(best.note_id),
      checked: best.verb === 'check' && checkedAt !== undefined ? Boolean(checkedAt) && checkedAt > best.at : null,
    };
  }

  function acknowledged(rec) {
    const id = rec.answer && rec.answer.note_id;
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return false;
    return fs.existsSync(path.join(handledDir, `${id}.note`));
  }

  function snapshot() {
    const t = now();
    const startOfDay = new Date(t);
    startOfDay.setHours(0, 0, 0, 0);
    const all = listAsks(dirs.asks);
    const work = readWork();
    refreshGithub();
    refreshPrs(all);
    const asks = listAsks(dirs.asks)
      .filter((r) => r.status !== 'closed' || (r.closed_at && new Date(r.closed_at) >= startOfDay))
      .map((r) => {
        const row = {
          ...r,
          awake: r.status === 'sleeping' && Boolean(r.until) && new Date(r.until) <= t,
          acknowledged: acknowledged(r),
          ...(r.kind === 'wait' ? { request: waitRequest(work, r.id, r.created_at, r.checked_at) } : {}),
        };
        return r.kind === 'signoff' ? liveOverlay(withViews(withRequestState(row))) : withViews(row);
      });
    const backlog = readBacklog();
    const items = backlog.items.map((i) => {
      const w = work[i.id];
      return w ? { ...i, work: { ...w, verb: w.verb || 'start', acknowledged: noteHandled(w.note_id), reply: noteReply(w.note_id) } } : i;
    });
    const fl = fleet();
    let prs = { status: 'off', error: null, checked_at: null, refresh_s: PRS_TTL_MS / 1000, capped: [], mine: [], asked: [], dismissed: [], merged_today: [] };
    if (githubSetting() !== 'off') {
      const merged = github.items.filter((g) => new Date(g.at) >= startOfDay).map((g) => {
        const r = prRef(g.url);
        return { url: g.url, at: g.at, repo: r ? r.repo : null, number: r ? r.number : null, ref: r ? r.ref : null, title: r ? g.title.replace(/^\S+ \d+: /, '') : g.title };
      });
      const sent = {};
      for (const [k, v] of Object.entries(work)) if (k.startsWith('pr:') && v && v.note_id) sent[k.slice(3)] = { at: v.at, note: v.note, acknowledged: noteHandled(v.note_id) };
      prs = prsBlock(prRead, fl, merged, { dismissals: readDismissals().items, sent });
      const open = new Map(prs.mine.map((p) => [p.url, p]));
      const mergedUrls = new Set(github.items.map((g) => g.url));
      for (const hm of fl.homes) hm.workers = hm.workers.map((w) => ({ ...w, stage: prStage(w, open, mergedUrls) }));
    }
    return {
      schema: 'fm-dashboard-state.v1',
      generated: t.toISOString(),
      answering: true,
      asks,
      waiting_holds: waitingHolds().map((h) => ({ ...h, request: waitRequest(work, h.id, h.asked) })),
      backlog: { available: backlog.available, error: backlog.error, items },
      done: doneFeed(all, backlog),
      fleet: fl,
      prs,
      sources: { github: github.status, github_error: github.error, drafts: draftsSetting(), drafts_error: drafts.error, done_days: DONE_DAYS, internal_host: readSetting(dirs.config, 'dashboard-internal-host').toLowerCase() },
    };
  }

  function notifierCommand(title, message, url) {
    if (env.FM_DASHBOARD_NOTIFIER) return [env.FM_DASHBOARD_NOTIFIER, [title, message, url]];
    if (process.platform !== 'darwin') return null;
    const dirsOnPath = (env.PATH || '').split(':').concat(['/opt/homebrew/bin', '/usr/local/bin']);
    for (const d of dirsOnPath) {
      const p = path.join(d, 'terminal-notifier');
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return [p, ['-title', title, '-message', message, '-open', url, '-group', `fm-dashboard-${url.split('#')[1] || 'page'}`]];
      } catch {
        // keep looking
      }
    }
    const q = (s) => `"${String(s).replace(/[\\"]/g, '\\$&')}"`;
    return ['osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`]];
  }

  function notify(rec, why) {
    notifyRaw(`Firstmate: ${rec.id} ${why}`, rec.title, `http://127.0.0.1:${port}/#${rec.id}`);
  }

  function notifyRaw(title, message, url) {
    if (readSetting(dirs.config, 'dashboard-alerts') === 'off') return;
    const cmd = notifierCommand(title, message, url);
    if (!cmd) return;
    try {
      const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } catch {
      // a missing notifier never breaks the page
    }
  }

  // Alerts fire for questions that appear, reopen, or wake from Later while
  // this server runs; records already present at start are not re-announced.
  function alerts(snap) {
    for (const rec of snap.asks) {
      if (FmOrder.sectionOf(rec) !== 'answer') continue;
      const prev = lastStatus.get(rec.id);
      lastStatus.set(rec.id, rec.status);
      if (!primed) {
        if (rec.awake) alertedWake.add(`${rec.id}@${rec.until}`);
        continue;
      }
      if (rec.status === 'open' && prev !== 'open') notify(rec, prev === undefined ? 'needs you' : 'is back');
      const wakeKey = `${rec.id}@${rec.until}`;
      if (rec.awake && !alertedWake.has(wakeKey)) {
        alertedWake.add(wakeKey);
        notify(rec, 'is back from Later');
      }
    }
    primed = true;
    nudgeOldSignoffs(snap);
  }

  // One desktop notification per sign-off once it has waited a day, remembered in
  // state/dashboard/signoff-nudges.json so a restart does not repeat it. Several crossing at once
  // share one notification.
  function nudgeOldSignoffs(snap) {
    const t = now().getTime();
    const open = snap.asks.filter((r) => FmOrder.isSignoffOpen(r));
    const old = open.filter((r) => t - Date.parse(r.created_at) >= DAY_MS);
    let done = {};
    try {
      done = JSON.parse(fs.readFileSync(nudgeFile, 'utf8')) || {};
    } catch {
      // none sent yet
    }
    const due = old.filter((r) => !done[r.id]);
    const openIds = new Set(open.map((r) => r.id));
    const kept = Object.fromEntries(Object.entries(done).filter(([id]) => openIds.has(id)));
    if (!due.length && Object.keys(kept).length === Object.keys(done).length) return;
    if (due.length === 1) notify(due[0], 'has waited a day for your sign-off');
    else if (due.length > 1) notifyRaw(`Firstmate: ${due.length} sign-offs have waited over a day`, due.map((r) => r.title).join(' · '), `http://127.0.0.1:${port}/`);
    for (const r of due) kept[r.id] = new Date(t).toISOString();
    try {
      fs.mkdirSync(path.dirname(nudgeFile), { recursive: true });
      const tmp = `${nudgeFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(kept, null, 2)}\n`);
      fs.renameSync(tmp, nudgeFile);
    } catch (err) {
      process.stderr.write(`fm-dashboard: sign-off nudge record failed: ${err.message}\n`);
    }
  }

  function summaryOf(snap) {
    const { done, ...rest } = snap;
    return {
      ...rest,
      view: 'summary',
      backlog: { available: snap.backlog.available, error: snap.backlog.error, count: snap.backlog.items.length },
      counts: FmOrder.counts(snap.asks, snap.waiting_holds, { prs: snap.prs, fleet: snap.fleet, now: now().getTime() }),
      now: FmOrder.nowOrder(snap.asks),
      review: FmOrder.reviewOrder(snap.asks),
      signoff: FmOrder.signoffOrder(snap.asks),
    };
  }

  function broadcast(summary) {
    const json = summary ? summaryJson : snapshotJson;
    for (const res of clients) if (res.fmSummary === summary) res.write(`event: state\ndata: ${json}\n\n`);
  }

  function refresh() {
    let snap;
    try {
      migrateBranchSignoffs(dirs.asks, now());
    } catch (err) {
      process.stderr.write(`fm-dashboard: branch sign-off migration failed: ${err.message}\n`);
    }
    try {
      snap = snapshot();
    } catch (err) {
      process.stderr.write(`fm-dashboard: snapshot failed: ${err.message}\n`);
      return;
    }
    alerts(snap);
    const { generated, ...rest } = snap;
    const json = JSON.stringify(snap);
    const sig = JSON.stringify(rest);
    snapshotJson = json;
    const sum = summaryOf(snap);
    const { generated: sumGenerated, ...sumRest } = sum;
    const sumSig = JSON.stringify(sumRest);
    summaryJson = JSON.stringify(sum);
    if (sig !== signature) {
      signature = sig;
      broadcast(false);
    }
    if (sumSig !== summarySignature) {
      summarySignature = sumSig;
      broadcast(true);
    }
  }

  function schedule() {
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      refresh();
    }, DEBOUNCE_MS);
  }

  function watchDir(dir, filter) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const w = fs.watch(dir, (_event, name) => {
        if (!filter || !name || filter(String(name))) schedule();
      });
      w.on('error', () => {});
      return w;
    } catch {
      return null;
    }
  }

  function hostAllowed(req) {
    const host = req.headers.host || '';
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  function send(res, code, type, body, extra = {}) {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extra,
    });
    res.end(body);
  }

  function sendJson(res, code, value) {
    send(res, code, 'application/json; charset=utf-8', `${JSON.stringify(value)}\n`);
  }

  function originAllowed(req) {
    const origin = req.headers.origin || '';
    return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  }

  function herdrAllowed(req) {
    return !req.headers.origin && req.headers['x-firstmate-client'] === 'herdr';
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size <= BODY_LIMIT) chunks.push(chunk);
      });
      req.on('end', () => {
        if (size > BODY_LIMIT) reject(new HttpError(413, 'the answer is too large'));
        else resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', reject);
    });
  }

  // The text firstmate reads, in the shape Lavish answers already carry.
  function answerText(a) {
    let what = a.choices && a.choices.length ? a.choices.join('; ') : a.choice || '(comment only)';
    if (a.action === 'later') what = `Later, until ${a.until}`;
    if (a.action === 'drop') what = "Drop it, I'm not doing this";
    return { what, comment: a.note ? ` | comment: ${a.note}` : '' };
  }

  // Hands the answer to firstmate through bin/fm-inbox.sh, which records it
  // durably and appends one wake before returning. A held ask's answer or drop
  // goes through the keyed-answer intake; everything else is a plain note. The
  // request id is fixed per ask revision and action, so a retry replays rather
  // than sending twice.
  async function deliver(rec, a) {
    const requestId = `dash-${rec.id}-r${rec.revision}-${a.action}`;
    const { what, comment } = answerText(a);
    const verbs = (rec.options || []).some((o) => o.verb);
    const release = rec.release && a.action === 'answer'
      && (!verbs || (rec.options || []).some((o) => o.verb === 'go' && o.label === a.choice));
    const args = rec.task && a.action !== 'later'
      ? ['answer', '--request-id', requestId, '--source', `the dashboard (${rec.id})`, '--json',
        ...(a.choice && a.action === 'answer' ? ['--label', a.choice] : []),
        ...(rec.task_home ? ['--home', rec.task_home] : []),
        ...(release ? ['--release'] : []),
        '--', rec.task, `${what}${comment}`]
      : ['note', '--request-id', requestId, '--json', '--',
        `Captain answer from the dashboard [${rec.key}] ${rec.id} ${rec.title}: ${what}${comment}`];
    const { receipt, status } = args[0] === 'answer'
      ? await keyedInbox(rec, args, requestId, release, `${what}${comment}`)
      : await inboxAsync(args);
    return { request_id: requestId, note_id: receipt.id, delivery: status === 3 ? 'saved' : 'announced' };
  }

  // A keyed answer can be recorded in the owning home and still fail to deliver,
  // most often when the hold intake outlives DELIVERY_TIMEOUT_MS. When that home's
  // hold is settled, the answer counts as delivered and firstmate gets the
  // receipt the interrupted call never wrote, under the same request id.
  async function keyedInbox(rec, args, requestId, release, words) {
    try {
      return await inboxAsync(args);
    } catch (err) {
      if (!(err instanceof HttpError) || !(await holdSettled(rec))) throw err;
      const why = err.message.replace(/^firstmate did not receive it: /, '');
      return inboxAsync(['note', '--request-id', requestId, '--json', '--',
        `Captain answered held task ${rec.task} from the dashboard (${rec.id})${rec.task_home ? ` in home ${rec.task_home}` : ''}`
        + `${release ? ', released' : ''} (its hold is settled, but delivery did not finish: ${why}; confirm the answer took effect`
        + `${release ? ' and the released work is dispatched' : ''}): ${words}`]);
    }
  }

  // True when the ask's task still exists but is no longer an open captain call
  // in the home that owns it (fm-captain-hold.sh `open` exits 1).
  function holdSettled(rec) {
    const owner = { ...env };
    if (rec.task_home) {
      delete owner.FM_STATE_OVERRIDE;
      delete owner.FM_DATA_OVERRIDE;
      delete owner.FM_CONFIG_OVERRIDE;
      owner.FM_HOME = rec.task_home;
    }
    return new Promise((resolve) => {
      const child = spawn(path.join(dirs.root, 'bin', 'fm-captain-hold.sh'), ['open', rec.task, '--distinguish-absent'],
        { env: owner, stdio: 'ignore' });
      const timer = setTimeout(() => child.kill('SIGTERM'), DELIVERY_TIMEOUT_MS);
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', (status) => { clearTimeout(timer); resolve(status === 1); });
    });
  }

  const ITEM_KEY_RE = /^[A-Za-z0-9._#/-]{1,80}$/;

  // A multi-select answer's picked labels, in the order the captain's page sent them.
  function parseChoices(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 50) throw new HttpError(400, 'choices must be a list of option labels');
    return [...new Set(raw.map((c) => oneLine(c, 500)).filter(Boolean))];
  }

  function parseAnswer(raw) {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'the request body is not JSON');
    }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'the request body must be an object');
    if (!validId(String(body.id || ''))) throw new HttpError(400, 'id must look like Q12');
    if (!Number.isInteger(body.revision)) throw new HttpError(400, 'revision must be an integer');
    if (!ACTIONS.has(body.action)) throw new HttpError(400, 'action must be answer, later, drop, wake or request');
    return {
      id: body.id,
      revision: body.revision,
      action: body.action,
      choice: oneLine(body.choice, 500),
      choices: parseChoices(body.choices),
      note: oneLine(body.note, 8000),
      until: body.until === undefined || body.until === null ? '' : String(body.until),
      item: body.item === undefined || body.item === null || body.item === '' ? null : String(body.item),
      request: body.request === undefined || body.request === null ? null : String(body.request),
    };
  }

  // The words firstmate reads for a sign-off press, and where they go. Every press
  // is a plain note, except the one that settles the whole ask on an ask linked to a
  // held task: that goes through the keyed-answer intake (go lifts the hold).
  async function deliverSignoff(rec, { option, targets, note, done }) {
    const names = targets.map((it) => (it.repo && it.number ? `${it.repo} ${it.number}` : it.label));
    const what = names.length ? names.join(', ') : rec.title;
    const comment = note ? ` | comment: ${note}` : '';
    const tag = createHash('sha1').update(targets.map((it) => it.key).join('|')).digest('hex').slice(0, 8);
    const requestId = `dash-${rec.id}-r${rec.revision}-${option.verb}-${tag}`;
    const keyed = rec.task && done && option.verb !== 'hold';
    const args = keyed
      ? ['answer', '--request-id', requestId, '--source', `the dashboard (${rec.id})`, '--json',
        '--label', option.label,
        ...(rec.task_home ? ['--home', rec.task_home] : []),
        ...(rec.release && option.verb === 'go' ? ['--release'] : []),
        '--', rec.task, `${option.label} (${rec.id} ${what})${comment}`]
      : ['note', '--request-id', requestId, '--json', '--',
        `Captain ${rec.kind === 'review' ? 'review' : 'sign-off'} from the dashboard [${rec.key}] ${rec.id} ${what}: ${option.label}${comment}`];
    const { receipt, status } = keyed
      ? await keyedInbox(rec, args, requestId, rec.release && option.verb === 'go', `${option.label} (${rec.id} ${what})${comment}`)
      : await inboxAsync(args);
    return { request_id: requestId, note_id: receipt.id, delivery: status === 3 ? 'saved' : 'announced' };
  }

  // The row requests of a record with where firstmate has got to with each: pending
  // until its inbox note is acknowledged, then handled, with the reply when it left one.
  function withRequestState(rec) {
    if (!(rec.items || []).some((i) => i.requests)) return rec;
    const items = rec.items.map((i) => {
      if (!i.requests) return i;
      const requests = {};
      for (const [kind, q] of Object.entries(i.requests)) {
        const handled = noteHandled(q.note_id);
        requests[kind] = { ...q, state: handled ? 'handled' : 'pending', reply: handled ? noteReply(q.note_id) : null };
      }
      return { ...i, requests };
    });
    return { ...rec, items };
  }

  // {action: request, item, request: fix|comments} asks firstmate to deal with one row of a
  // sign-off (a failing check, new comments) without answering it: a plain note, recorded on
  // the item. A press while the earlier note is unacknowledged replays it (no new note); a
  // press once it was handled files a new note under a new id and says it was a repeat.
  function itemRequest(a) {
    const t = now();
    let sent = null;
    let saved;
    try {
      saved = mutateAsk(dirs.asks, a.id, (rec) => {
        if (!isItemized(rec)) throw new HttpError(409, `${a.id} is not waiting for a sign-off or review`);
        if (rec.status !== 'open' && rec.status !== 'sleeping') throw new HttpError(409, `${rec.id} is already ${rec.status}`);
        if (!ITEM_REQUESTS[a.request]) throw new HttpError(400, 'request must be fix or comments');
        const it = (rec.items || []).find((i) => i.key === a.item);
        if (!it) throw new HttpError(404, `${rec.id} has no item ${a.item}`);
        if (it.answer) throw new HttpError(409, `${a.item} already has an answer`);
        const prior = (it.requests || {})[a.request];
        const repeat = Boolean(prior) && noteHandled(prior.note_id);
        const n = prior ? prior.n + (repeat ? 1 : 0) : 1;
        const tag = createHash('sha1').update(`${it.key}|${a.request}`).digest('hex').slice(0, 8);
        const requestId = prior && !repeat ? prior.id : `dash-${rec.id}-${a.request}-${tag}-${n}`;
        const name = it.repo && it.number ? `${it.repo} ${it.number}` : it.label;
        const { receipt, status } = inbox(['note', '--request-id', requestId, '--json', '--',
          `Captain sign-off from the dashboard [${rec.key}] ${rec.id} ${name}: ${ITEM_REQUESTS[a.request]}${repeat ? ' (asked again: the earlier request was handled and the problem is back)' : ''}`]);
        sent = { item: it.key, kind: a.request, note_id: receipt.id, delivery: status === 3 ? 'saved' : 'announced', repeat };
        if (!prior || repeat) it.requests = { ...(it.requests || {}), [a.request]: { id: requestId, at: t.toISOString(), note_id: receipt.id, n } };
        return rec;
      }, t);
    } catch (err) {
      if (err instanceof AskError) throw new HttpError(/no such ask/.test(err.message) ? 404 : 409, err.message);
      throw err;
    }
    return { ...withRequestState(saved), request: sent };
  }

  // Answers one press on a sign-off for the item named, or every item without an
  // answer. Delivery runs first, so a record never says "sent" for a press firstmate
  // did not receive; the ask is answered once every item has one.
  async function answerSignoff(a, t, via) {
    const check = (rec) => {
      if (rec.revision !== a.revision) {
        throw new HttpError(409, `${rec.id} changed since the page showed it; read it again before answering`);
      }
      if (!isItemized(rec)) throw new HttpError(409, `${rec.id} is not waiting for a sign-off or review`);
      if (a.action !== 'answer' || !a.choice) throw new HttpError(400, 'pick one of the sign-off actions');
      if (rec.status !== 'open' && rec.status !== 'sleeping') throw new HttpError(409, `${rec.id} is already ${rec.status}`);
      if (a.item && !ITEM_KEY_RE.test(a.item)) throw new HttpError(400, 'item must be an item key');
    };
    const rec = readAsk(dirs.asks, a.id);
    check(rec);
    const dry = recordSignoffAnswer(structuredClone(rec), { via, choice: a.choice, note: a.note, item: a.item }, t);
    const sent = await deliverSignoff(rec, { option: dry.option, targets: dry.targets, note: a.note, done: dry.done });
    return mutateAsk(dirs.asks, a.id, (cur) => {
      check(cur);
      return recordSignoffAnswer(cur, { via, choice: a.choice, note: a.note, item: a.item, ...sent }, t).rec;
    }, t);
  }

  // Asks whose answer is being delivered. Delivery runs outside the ask lock so the
  // server keeps serving; this keeps a second answer to the same ask from going out
  // while the first is still on its way.
  const sending = new Set();

  // POST /api/answer {id, revision, action: answer|later|drop, choice?, note?, until?}
  // Delivers to firstmate, then records the answer, so the record never says
  // "sent" for something firstmate did not receive. 409 when the ask changed
  // since the page rendered it, is no longer answerable, or is mid-delivery.
  async function answer(a, via = 'dashboard') {
    if (a.action === 'wake') return wake(a, now());
    if (a.action === 'request') return itemRequest(a);
    if (sending.has(a.id)) throw new HttpError(409, `an answer to ${a.id} is still being sent`);
    sending.add(a.id);
    try {
      return await answerNow(a, via);
    } catch (err) {
      if (err instanceof AskError) throw new HttpError(/no such ask/.test(err.message) ? 404 : 409, err.message);
      throw err;
    } finally {
      sending.delete(a.id);
    }
  }

  async function answerNow(a, via) {
    a = { ...a, choices: a.choices || [] };
    if (a.choices.length && a.action !== 'answer') throw new HttpError(400, 'choices only go with an answer');
    const t = now();
    if (listAsks(dirs.asks).some((r) => r.id === a.id && isItemized(r))) return answerSignoff(a, t, via);
    let until = null;
    if (a.action === 'later') {
      try {
        until = parseUntil(a.until, t);
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      if (new Date(until) <= t) throw new HttpError(400, 'pick a time in the future');
    }
    const check = (rec) => {
      if (rec.revision !== a.revision) {
        throw new HttpError(409, `${rec.id} changed since the page showed it; read it again before answering`);
      }
      if (rec.kind === 'wait') throw new HttpError(409, `${rec.id} is waiting on ${rec.waiting_on}, not on you`);
      if (rec.status !== 'open' && rec.status !== 'sleeping') {
        throw new HttpError(409, `${rec.id} is already ${rec.status}`);
      }
      if (a.action === 'answer' && !a.choice && !a.note && !a.choices.length) throw new HttpError(400, 'pick an option or write a note');
      if (a.choice && !(rec.options || []).some((o) => o.label === a.choice)) {
        throw new HttpError(400, `"${a.choice}" is not one of ${rec.id}'s options`);
      }
      if (a.choices.length) {
        if (!rec.multi) throw new HttpError(400, `${rec.id} takes one pick, not several`);
        if (a.choice) throw new HttpError(400, 'send choices or a choice, not both');
        const bad = a.choices.find((c) => !(rec.options || []).some((o) => o.label === c));
        if (bad) throw new HttpError(400, `"${bad}" is not one of ${rec.id}'s options`);
      }
    };
    const rec = readAsk(dirs.asks, a.id);
    // One pick is a valid answer to a pick-several question, and a client that only sends `choice` (the Herdr sidebar) still works.
    if (rec.multi && a.action === 'answer' && a.choice && !a.choices.length) a = { ...a, choices: [a.choice], choice: '' };
    check(rec);
    const sent = await deliver(rec, { ...a, until });
    return mutateAsk(dirs.asks, a.id, (cur) => {
      check(cur);
      return recordAnswer(cur, {
        via, action: a.action, choice: a.choices.length ? a.choices.join('; ') : a.choice || null,
        ...(a.choices.length ? { choices: a.choices } : {}), note: a.note || null, until, ...sent,
      }, t);
    }, t);
  }

  // {action: wake} brings a snoozed ask back now. Firstmate already knows it
  // was deferred and acts only on an answer, so nothing is sent.
  function wake(a, t) {
    try {
      return mutateAsk(dirs.asks, a.id, (rec) => {
        if (rec.revision !== a.revision) {
          throw new HttpError(409, `${rec.id} changed since the page showed it; read it again first`);
        }
        if (rec.status !== 'sleeping') throw new HttpError(409, `${rec.id} is ${rec.status}, not snoozed`);
        if (isItemized(rec)) return wakeSignoff(rec);
        rec.status = 'open';
        rec.until = null;
        return rec;
      }, t);
    } catch (err) {
      if (err instanceof AskError) throw new HttpError(/no such ask/.test(err.message) ? 404 : 409, err.message);
      throw err;
    }
  }

  function parseWork(raw) {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'the request body is not JSON');
    }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'the request body must be an object');
    const verb = parseVerb(body.verb);
    const task = parseTask(body.task, verb);
    const request = String(body.request || '');
    if (!/^[A-Za-z0-9]{6,40}$/.test(request)) throw new HttpError(400, 'request must be a short random id');
    return { task, request, verb, note: oneLine(body.note, 8000) };
  }

  function parseVerb(raw) {
    const verb = raw === undefined || raw === null ? 'start' : String(raw);
    if (!VERBS.has(verb)) throw new HttpError(400, 'verb must be start, decide, close, check or stop');
    return verb;
  }

  // A backlog item is named by its task id; a wait by its ask id (Q12) or, for a
  // captain-view wait, the card's key (an owner-qualified key keeps its slash).
  function parseTask(raw, verb) {
    const task = String(raw || '');
    if (WAIT_VERBS.includes(verb)) {
      if (!/^[A-Za-z0-9(][A-Za-z0-9._()/-]{0,120}$/.test(task) || task.includes('..')) {
        throw new HttpError(400, 'task must be a wait id');
      }
    } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(task)) {
      throw new HttpError(400, 'task must be a backlog task id');
    }
    return task;
  }

  const recordKey = (verb, task) => (WAIT_VERBS.includes(verb) ? `${verb}:${task}` : task);
  const requestToken = (text) => text.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64);

  // Runs bin/fm-inbox.sh with --json and returns its receipt and exit status;
  // anything but a receipt (exit 0, or 3 for saved-but-not-alerted) is a 502.
  function inbox(args) {
    return inboxReceipt(spawnSync(path.join(dirs.root, 'bin', 'fm-inbox.sh'), args, {
      env, encoding: 'utf8', timeout: DELIVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024,
    }));
  }

  // The same, without blocking the server: a keyed answer runs the captain-hold
  // intake, which takes seconds, and the page must keep updating meanwhile.
  function inboxAsync(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(path.join(dirs.root, 'bin', 'fm-inbox.sh'), args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (d) => { if (stdout.length < 1024 * 1024) stdout += d; });
      child.stderr.setEncoding('utf8').on('data', (d) => { if (stderr.length < 1024 * 1024) stderr += d; });
      const timer = setTimeout(() => child.kill('SIGTERM'), DELIVERY_TIMEOUT_MS);
      child.on('error', (error) => { clearTimeout(timer); reject(new HttpError(502, `firstmate did not receive it: ${error.message}`)); });
      child.on('close', (status, signal) => {
        clearTimeout(timer);
        try {
          resolve(inboxReceipt({ stdout, stderr, status, error: signal ? new Error(`stopped by ${signal}`) : null }));
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  function inboxReceipt(run) {
    const lines = String(run.stdout || '').trim().split('\n');
    let receipt = null;
    try {
      receipt = JSON.parse(lines[lines.length - 1]);
    } catch {
      receipt = null;
    }
    if (run.error || (run.status !== 0 && run.status !== 3) || !receipt || !receipt.id) {
      const why = String(run.stderr || '').trim().split('\n').filter(Boolean).slice(-2).join(' ')
        || (run.error ? run.error.message : `exit ${run.status}`);
      throw new HttpError(502, `firstmate did not receive it: ${why}`);
    }
    return { receipt, status: run.status };
  }

  function writeWork(task, record) {
    withLock(dirs.asks, () => {
      const all = readWork();
      all[task] = record;
      fs.mkdirSync(path.dirname(workFile), { recursive: true });
      const tmp = `${workFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
      fs.renameSync(tmp, workFile);
    });
  }

  function readDismissals() {
    try {
      const v = JSON.parse(fs.readFileSync(dismissFile, 'utf8'));
      if (v && v.items && typeof v.items === 'object' && !Array.isArray(v.items)) return { v: 1, items: v.items };
    } catch {
      // none yet
    }
    return { v: 1, items: {} };
  }

  function writeDismissals(change) {
    withLock(dirs.asks, () => {
      const all = readDismissals();
      if (change(all.items) === false) return;
      fs.mkdirSync(path.dirname(dismissFile), { recursive: true });
      const tmp = `${dismissFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, dismissFile);
    });
  }

  // After an ok, uncapped read: a per-PR dismissal whose PR the read no longer lists has closed or
  // merged, so it goes. Repo dismissals stay until the captain restores them.
  function pruneDismissals(listed) {
    const gone = Object.entries(readDismissals().items).filter(([k, v]) => v.scope !== 'repo' && !k.startsWith('repo:') && !listed.has(k));
    if (!gone.length) return;
    try {
      writeDismissals((items) => { for (const [k] of gone) delete items[k]; });
    } catch (err) {
      process.stderr.write(`fm-dashboard: PR dismissal cleanup failed: ${err.message}\n`);
    }
  }

  const readPr = (url) => {
    const p = (prRead.prs || []).find((x) => x.url === url);
    if (!p) throw new HttpError(409, 'that PR is not in the current read from GitHub');
    return p;
  };

  // POST /api/pr/dismiss {url, scope: pr|repo, reason, note?, request}
  // Tells firstmate first, then records the dismissal, so a failed note stores nothing and the
  // page's retry with the same request id replays the same note. A key already dismissed returns
  // its record (reused: true).
  function dismissPr(d) {
    const p = readPr(d.url);
    const key = d.scope === 'repo' ? `repo:${String(p.repo).toLowerCase()}` : p.url;
    const have = readDismissals().items[key];
    if (have) return { key, reused: true, ...have };
    const requestId = `dash-dismiss-${requestToken(key)}-${d.request}`;
    const what = d.scope === 'repo' ? `every PR in ${p.repo}` : `${p.url} (${p.title})`;
    const text = `Captain dismissed ${what} from the dashboard: ${PR_REASONS[d.reason]}`
      + ` (${d.scope === 'repo' ? 'every PR in this repo' : 'this PR'})${d.note ? ` | note: ${d.note}` : ''}`;
    const { receipt, status } = inbox(['note', '--request-id', requestId, '--json', '--', text]);
    const record = {
      reason: d.reason, note: d.note || null, scope: d.scope, at: now().toISOString(), request_id: requestId, note_id: receipt.id,
      delivery: status === 3 ? 'saved' : 'announced', repo: p.repo, url: d.scope === 'repo' ? null : p.url,
    };
    writeDismissals((items) => { items[key] = record; });
    return { key, reused: false, text, ...record };
  }

  // POST /api/pr/restore {key, request}
  function restorePr(r) {
    if (!readDismissals().items[r.key]) throw new HttpError(404, 'nothing is dismissed under that key');
    const what = r.key.startsWith('repo:') ? r.key.slice(5) : r.key;
    const text = `Captain restored ${what} on the dashboard; drop any preference recorded from that dismissal`;
    const { receipt, status } = inbox(['note', '--request-id', `dash-restore-${requestToken(r.key)}-${r.request}`, '--json', '--', text]);
    writeDismissals((items) => { delete items[r.key]; });
    return { key: r.key, note_id: receipt.id, delivery: status === 3 ? 'saved' : 'announced' };
  }

  // POST /api/pr/send {url, note, request}
  // Hands one PR to firstmate. Idempotent by request id only: a second send with another note is
  // a second instruction, and the record keeps the latest.
  function sendPr(s) {
    const p = readPr(s.url);
    const key = `pr:${p.url}`;
    const requestId = `dash-work-${requestToken(key)}-${s.request}`;
    const text = `Captain from the dashboard: about PR ${p.url} (${p.title}): ${s.note}`;
    const { receipt, status } = inbox(['note', '--request-id', requestId, '--json', '--', text]);
    const record = {
      verb: 'pr', at: now().toISOString(), note: s.note, request_id: requestId, note_id: receipt.id,
      delivery: status === 3 ? 'saved' : 'announced', nudges: 0, nudged_at: null,
    };
    writeWork(key, record);
    return { url: p.url, text, ...record };
  }

  function parsePrBody(raw) {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'the request body is not JSON');
    }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'the request body must be an object');
    const request = String(body.request || '');
    if (!/^[A-Za-z0-9]{6,40}$/.test(request)) throw new HttpError(400, 'request must be a short random id');
    return { body, request };
  }
  const prUrl = (raw) => {
    const url = String(raw || '');
    if (url.length > 300 || !prRef(url)) throw new HttpError(400, 'url must be a GitHub pull request URL');
    return url;
  };

  function parseDismiss(raw) {
    const { body, request } = parsePrBody(raw);
    const scope = body.scope === 'repo' ? 'repo' : body.scope === 'pr' ? 'pr' : null;
    if (!scope) throw new HttpError(400, 'scope must be pr or repo');
    if (!Object.hasOwn(PR_REASONS, String(body.reason))) throw new HttpError(400, `reason must be one of ${Object.keys(PR_REASONS).join(', ')}`);
    return { url: prUrl(body.url), scope, reason: String(body.reason), note: oneLine(body.note, 300), request };
  }

  function parseRestore(raw) {
    const { body, request } = parsePrBody(raw);
    const key = String(body.key || '');
    if (!(/^repo:[a-z0-9._-]+\/[a-z0-9._-]+$/.test(key) || (key.length <= 300 && prRef(key)))) throw new HttpError(400, 'key must be a PR URL or repo:<owner>/<name>');
    return { key, request };
  }

  function parseSend(raw) {
    const { body, request } = parsePrBody(raw);
    const note = oneLine(body.note, 500);
    if (!note) throw new HttpError(400, 'say what firstmate should do with the PR');
    return { url: prUrl(body.url), note, request };
  }

  // POST /api/work {task, request, verb?, note?}
  // Hands one request to firstmate as an inbox note, then records it. verb is
  // start (the default; a queued item), decide (a captain-held item becomes a
  // question), close (a queued or held item firstmate closes if it is done), or
  // check or stop (a wait). A task holds one request per verb
  // until firstmate acknowledges it, so a second request returns the open one
  // (reused: true) instead of sending another note, and the page's request id
  // makes a retried click replay rather than resend.
  function work(w) {
    const verb = w.verb || 'start';
    const onWait = WAIT_VERBS.includes(verb);
    const target = onWait ? waitTarget(w.task) : backlogTarget(w.task, verb);
    const key = recordKey(verb, target.id);
    const open = readWork()[key];
    if (onWait) target.check();
    if (open && open.note_id && !noteHandled(open.note_id) && (open.verb || 'start') === verb) {
      return { task: target.id, reused: true, ...open, verb };
    }
    if (!onWait) target.check();
    const requestId = onWait ? `dash-work-${requestToken(key)}-${w.request}` : `dash-work-${w.task}-${w.request}`;
    const text = `Captain from the dashboard: ${REQUEST_TEXT[verb]} [${target.ref}] ${target.title}`
      + (onWait ? '' : ` | comment: ${w.note || '(none)'}`);
    const { receipt, status } = inbox(['note', '--request-id', requestId, '--json', '--', text]);
    const record = {
      verb, at: now().toISOString(), note: w.note || null, request_id: requestId, note_id: receipt.id,
      delivery: status === 3 ? 'saved' : 'announced', nudges: 0, nudged_at: null,
    };
    writeWork(key, record);
    return { task: target.id, text, reused: false, ...record };
  }

  function backlogTarget(task, verb) {
    const backlog = readBacklog(true);
    if (!backlog.available) throw new HttpError(503, `the backlog cannot be read: ${backlog.error}`);
    const item = backlog.items.find((i) => i.id === task);
    if (!item) throw new HttpError(404, `${task} is not an open item in this backlog`);
    const check = () => {
      if (verb === 'start') {
        if (item.state !== 'queued') throw new HttpError(409, `${task} is ${item.state.replace('_', ' ')}, not queued`);
        return;
      }
      if (verb === 'close') {
        if (item.state === 'in_flight') throw new HttpError(409, `${task} is being worked on, so it cannot be closed from here`);
        return;
      }
      if (item.state !== 'held' || item.hold_kind !== 'captain') {
        throw new HttpError(409, `${task} is not held for you, so there is no decision to make`);
      }
      const asked = listAsks(dirs.asks).find((r) => r.task === task && r.status !== 'closed');
      if (asked) throw new HttpError(409, `${task} already has a question, ${asked.id}`);
    };
    return { id: task, ref: `backlog ${task}`, title: item.title, check };
  }

  function waitTarget(task) {
    if (validId(task)) {
      const rec = listAsks(dirs.asks).find((r) => r.id === task);
      if (!rec) throw new HttpError(404, `${task} is not an ask`);
      const check = () => {
        if (rec.kind !== 'wait') throw new HttpError(409, `${task} is a question for you, not a wait`);
        if (rec.status !== 'open' && rec.status !== 'sleeping') throw new HttpError(409, `${task} is already ${rec.status}`);
      };
      return { id: task, ref: task, title: rec.title, check };
    }
    const hold = waitingHolds().find((h) => h.id === task || h.key === task);
    if (!hold) throw new HttpError(404, `${task} is not a wait`);
    return { id: hold.id, ref: `backlog ${hold.id}`, title: hold.title, check: () => {} };
  }

  // POST /api/work/nudge {task, verb?}
  // Reminds firstmate of a request it has not acknowledged. A request that was
  // saved but never alerted is announced; one already announced gets a short
  // reminder note that names the same request, so it is still acted on once.
  // At most one nudge per NUDGE_GAP_MS.
  function nudge(task, verb = 'start') {
    const key = recordKey(verb, task);
    const rec = readWork()[key];
    if (!rec || !rec.note_id || (rec.verb || 'start') !== verb) throw new HttpError(404, `there is no ${verb} request for ${task}`);
    if (noteHandled(rec.note_id)) throw new HttpError(409, `firstmate already has the request for ${task}`);
    const t = now();
    if (rec.nudged_at && t - new Date(rec.nudged_at) < NUDGE_GAP_MS) {
      throw new HttpError(429, 'firstmate was nudged less than a minute ago');
    }
    const announced = inbox(['announce', '--json', rec.note_id]);
    let how = 'announced';
    if (announced.receipt.outcome !== 'created') {
      const n = (rec.nudges || 0) + 1;
      const ref = WAIT_VERBS.includes(verb) ? task : `backlog ${task}`;
      const text = `Captain from the dashboard: reminder, still waiting on the ${NUDGE_NAME[verb]} request for [${ref}]`
        + ` (inbox note ${rec.note_id}). It is the same request, not a new one.`;
      const sent = inbox(['note', '--request-id', `dash-nudge-${requestToken(key)}-${rec.note_id}-${n}`, '--json', '--', text]);
      how = sent.status === 3 ? 'saved' : 'reminded';
    }
    const record = { ...rec, verb, nudges: (rec.nudges || 0) + 1, nudged_at: t.toISOString() };
    writeWork(key, record);
    return { task, how, ...record };
  }

  function parseOpen(raw) {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'the request body is not JSON');
    }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'the request body must be an object');
    const id = body.id === undefined || body.id === null ? null : String(body.id);
    if (id !== null && !validId(id)) throw new HttpError(400, 'id must look like Q12');
    const file = String(body.path || '');
    if (!file.startsWith('/') || file.length > 4096) throw new HttpError(400, 'path must be an absolute path');
    return { id, file };
  }

  function openerCommand(file) {
    if (env.FM_DASHBOARD_OPENER) return [env.FM_DASHBOARD_OPENER, [file]];
    if (process.platform === 'darwin') return ['/usr/bin/open', [file]];
    return ['xdg-open', [file]];
  }

  // Every local path the page shows outside the asks: backlog links and
  // report paths in the done feed.
  function shownPaths() {
    const found = new Set();
    const backlog = readBacklog();
    for (const i of [...backlog.items, ...(backlog.done || [])]) {
      for (const l of i.links || []) if (l.path) found.add(l.path);
    }
    for (const d of statusDone(new Date(now().getTime() - DONE_DAYS * DAY_MS))) {
      if (d.report && d.report.startsWith('/')) found.add(d.report);
      for (const m of String(d.title).matchAll(LOCAL_PATH_RE)) found.add(m[0]);
    }
    return found;
  }

  // POST /api/open {id?, path}
  // Opens a local file in the captain's default app for its type. With id,
  // only a path written in that ask's own text; without, only a path the page
  // shows (an ask, a backlog item or a finished job). The file must exist.
  function openFile(o) {
    if (o.id) {
      const rec = listAsks(dirs.asks).find((r) => r.id === o.id);
      if (!rec) throw new HttpError(404, `${o.id} is not an ask`);
      if (!askPaths(rec).includes(o.file)) throw new HttpError(403, `${o.id} does not mention that path`);
    } else if (!listAsks(dirs.asks).some((r) => askPaths(r).includes(o.file)) && !shownPaths().has(o.file)) {
      throw new HttpError(403, 'the page does not show that path');
    }
    if (!fs.existsSync(o.file)) throw new HttpError(404, `${o.file} does not exist`);
    const [cmd, args] = openerCommand(o.file);
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
    } catch (err) {
      throw new HttpError(502, `the file could not be opened: ${err.message}`);
    }
    return { id: o.id, path: o.file };
  }

  // The data/ folders GET /files/ serves from: this home's and each local secondmate's, as
  // written and as their real paths.
  function dataRoots() {
    const roots = [dataDir];
    try {
      for (const m of parseSecondmates(fs.readFileSync(matesFile, 'utf8'))) if (!m.host && m.home) roots.push(path.join(m.home, 'data'));
    } catch {
      // no secondmates registered
    }
    const out = new Set();
    for (const r of roots) {
      out.add(path.resolve(r));
      try {
        out.add(fs.realpathSync(r));
      } catch {
        // a home without a data folder serves nothing
      }
    }
    return [...out];
  }

  // Strictly below root, with no dot-named part (so no .env, no hidden folder).
  function under(root, p) {
    const rel = path.relative(root, p);
    return rel !== '' && !path.isAbsolute(rel) && !rel.split(path.sep).some((s) => s.startsWith('.'));
  }

  // What GET /files/ may serve for an absolute path: a folder, or a regular file of a FILE_TYPES
  // type, whose path both as written and after resolving symlinks lies under a data root.
  function servable(file) {
    const abs = path.resolve(file);
    const roots = dataRoots();
    if (!roots.some((r) => under(r, abs))) throw new HttpError(403, 'only files in a firstmate data folder are served');
    let real;
    let st;
    try {
      real = fs.realpathSync(abs);
      st = fs.statSync(real);
    } catch {
      throw new HttpError(404, 'there is no such file');
    }
    if (!roots.some((r) => under(r, real))) throw new HttpError(403, 'only files in a firstmate data folder are served');
    if (st.isDirectory()) return { real, dir: true };
    const type = FILE_TYPES[path.extname(real).toLowerCase()];
    if (!st.isFile() || !type) throw new HttpError(403, 'that kind of file is not served');
    return { real, dir: false, type, size: st.size };
  }

  const fileUrl = (abs) => `/files${path.resolve(abs).split('/').map(encodeURIComponent).join('/')}`;

  function htmlPages(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((d) => !d.name.startsWith('.') && PAGE_EXTS.has(path.extname(d.name).toLowerCase()) && (d.isFile() || d.isSymbolicLink()))
        .map((d) => d.name).sort();
    } catch {
      return [];
    }
  }

  // How the page shows an item's path: null leaves it to POST /api/open.
  function itemView(file) {
    let v;
    try {
      v = servable(file);
    } catch {
      return null;
    }
    if (v.dir) {
      const pages = htmlPages(v.real).length;
      return pages ? { kind: 'folder', url: `${fileUrl(file)}/`, pages } : null;
    }
    const ext = path.extname(v.real).toLowerCase();
    if (IMAGE_EXTS.has(ext)) return { kind: 'image', url: fileUrl(file), bytes: v.size };
    if (PAGE_EXTS.has(ext)) return { kind: 'page', url: fileUrl(file), bytes: v.size };
    return null;
  }

  function withViews(rec) {
    if (!(rec.items || []).some((i) => i.path)) return rec;
    return { ...rec, items: rec.items.map((i) => (i.path ? { ...i, view: itemView(i.path) } : i)) };
  }

  // The absolute path a /files/ URL names, decoding each segment on its own so an encoded
  // slash or dot-dot cannot climb out of it.
  function filesPath(pathname) {
    const parts = pathname.slice('/files'.length).split('/').slice(1);
    const folder = parts.length > 1 && parts[parts.length - 1] === '';
    if (folder) parts.pop();
    const segs = parts.map((s) => {
      let d;
      try {
        d = decodeURIComponent(s);
      } catch {
        throw new HttpError(400, 'that path is not valid');
      }
      if (!d || d === '.' || d === '..' || /[/\\\0]/.test(d)) throw new HttpError(403, 'that path is not served');
      return d;
    });
    return { file: `/${segs.join('/')}`, folder };
  }

  function sendServed(res, v) {
    res.writeHead(200, {
      'Content-Type': v.type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': FILES_CSP,
    });
    fs.createReadStream(v.real).on('error', () => res.destroy()).pipe(res);
  }

  // GET /files/<abs path>: see servable(). A folder URL without its trailing slash redirects to
  // it, so the pages inside resolve their relative links against the folder.
  function serveFile(res, url) {
    const { file, folder } = filesPath(url.pathname);
    const v = servable(file);
    if (!v.dir) {
      if (folder) throw new HttpError(404, 'that is not a folder');
      return sendServed(res, v);
    }
    if (!folder) {
      res.writeHead(301, { Location: `${url.pathname}/${url.search}`, 'Cache-Control': 'no-store' });
      return res.end();
    }
    const pages = htmlPages(v.real);
    const index = pages.find((n) => /^index\.html?$/i.test(n));
    if (index) return sendServed(res, servable(path.join(file, index)));
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const name = esc(path.basename(file));
    const list = pages.map((n) => `<li><a href="${esc(encodeURIComponent(n))}">${esc(n)}</a></li>`).join('');
    return send(res, 200, 'text/html; charset=utf-8',
      `<!doctype html><meta charset="utf-8"><title>${name}</title><h1>${name}</h1><ul>${list || '<li>No pages here.</li>'}</ul>\n`,
      { 'Content-Security-Policy': FILES_CSP });
  }

  async function handle(req, res) {
    if (!hostAllowed(req)) return send(res, 403, 'text/plain; charset=utf-8', 'forbidden host\n');
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/files/')) {
      if (req.method !== 'GET') throw new HttpError(405, 'files are read with GET only');
      return serveFile(res, url);
    }
    if (req.method === 'GET' && UI_FILES[url.pathname]) {
      const [file, type] = UI_FILES[url.pathname];
      return send(res, 200, type, fs.readFileSync(path.join(uiDir, file)), { 'Content-Security-Policy': CSP });
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      refresh();
      return send(res, 200, 'application/json; charset=utf-8', `${url.searchParams.get('view') === 'summary' ? summaryJson : snapshotJson}\n`);
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });
      refresh();
      res.fmSummary = url.searchParams.get('view') === 'summary';
      res.write(`retry: 2000\nevent: state\ndata: ${res.fmSummary ? summaryJson : snapshotJson}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    if (req.method === 'POST' && url.pathname === '/api/answer') {
      const via = originAllowed(req) ? 'dashboard' : herdrAllowed(req) ? 'herdr' : null;
      if (!via) throw new HttpError(403, 'answers are accepted only from this page');
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'send the answer as application/json');
      }
      const a = parseAnswer(await readBody(req));
      const rec = await answer(a, via);
      refresh();
      const saved = rec.request ? rec.request.delivery : rec.answer && rec.answer.delivery;
      const warning = a.action !== 'wake' && saved === 'saved'
        ? 'Saved for firstmate, but it was not alerted; mention it in the terminal.'
        : null;
      return sendJson(res, 200, { ok: true, ask: rec, warning });
    }
    if (req.method === 'POST' && url.pathname === '/api/work') {
      if (!originAllowed(req)) throw new HttpError(403, 'requests are accepted only from this page');
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'send the request as application/json');
      }
      const sent = work(parseWork(await readBody(req)));
      refresh();
      const warning = sent.delivery === 'saved' ? 'Saved for firstmate, but it was not alerted; mention it in the terminal.' : null;
      return sendJson(res, 200, { ok: true, work: sent, warning });
    }
    if (req.method === 'POST' && url.pathname === '/api/open') {
      if (!originAllowed(req)) throw new HttpError(403, 'requests are accepted only from this page');
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'send the request as application/json');
      }
      return sendJson(res, 200, { ok: true, opened: openFile(parseOpen(await readBody(req))) });
    }
    const prRoutes = { '/api/pr/dismiss': [parseDismiss, dismissPr], '/api/pr/restore': [parseRestore, restorePr], '/api/pr/send': [parseSend, sendPr] };
    if (req.method === 'POST' && prRoutes[url.pathname]) {
      if (!originAllowed(req)) throw new HttpError(403, 'requests are accepted only from this page');
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'send the request as application/json');
      }
      const [parse, act] = prRoutes[url.pathname];
      const done = act(parse(await readBody(req)));
      refresh();
      const warning = done.delivery === 'saved' ? 'Saved for firstmate, but it was not alerted; mention it in the terminal.' : null;
      return sendJson(res, 200, { ok: true, result: done, warning });
    }
    if (req.method === 'POST' && url.pathname === '/api/work/nudge') {
      if (!originAllowed(req)) throw new HttpError(403, 'requests are accepted only from this page');
      if (!/^application\/json(;|$)/.test(req.headers['content-type'] || '')) {
        throw new HttpError(415, 'send the request as application/json');
      }
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        throw new HttpError(400, 'the request body is not JSON');
      }
      const verb = parseVerb(body && body.verb);
      const sent = nudge(parseTask(body && body.task, verb), verb);
      refresh();
      return sendJson(res, 200, { ok: true, work: sent });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message });
        else res.end();
        return;
      }
      process.stderr.write(`fm-dashboard: ${err.stack || err}\n`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  const timers = [];
  const watchers = [];

  function start(requestedPort) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, '127.0.0.1', () => {
        port = server.address().port;
        refresh();
        watchers.push(watchDir(dirs.asks, (n) => n.endsWith('.json')));
        watchers.push(watchDir(dirs.state, (n) => n === 'captain-view.json'));
        timers.push(setInterval(() => {
          const sig = pollSignature();
          if (sig !== lastPoll) {
            lastPoll = sig;
            refresh();
          }
        }, POLL_MS));
        timers.push(setInterval(refresh, WAKE_CHECK_MS));
        timers.push(setInterval(() => {
          for (const res of clients) res.write(': keepalive\n\n');
        }, HEARTBEAT_MS));
        resolve(port);
      });
    });
  }

  // A cheap change signature, so a missed watch event costs at most one poll.
  let lastPoll = '';
  function pollSignature() {
    const parts = [];
    for (const dir of [dirs.asks, handledDir]) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (dir === handledDir && !name.endsWith('.note')) continue;
          if (dir === dirs.asks && !name.endsWith('.json')) continue;
          const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
          parts.push(`${name}:${st ? st.mtimeMs : 0}`);
        }
      } catch {
        parts.push(`${dir}:absent`);
      }
    }
    for (const f of [viewFile, path.join(dataDir, 'backlog.md'), workFile, ...fleetFiles]) {
      const st = fs.statSync(f, { throwIfNoEntry: false });
      parts.push(`${f}:${st ? st.mtimeMs : 0}`);
    }
    for (const dir of [repliesDir, dirs.state]) {
      try {
        for (const name of fs.readdirSync(dir)) {
          if (dir === dirs.state && !name.endsWith('.status')) continue;
          const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
          parts.push(`${name}:${st ? st.mtimeMs : 0}`);
        }
      } catch {
        // absent until the first reply or status line
      }
    }
    return parts.join('|');
  }

  function close() {
    for (const t of timers) clearInterval(t);
    for (const w of watchers) if (w) w.close();
    for (const res of clients) res.end();
    clients.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { start, close, dirs, runDir, get port() { return port; } };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dash = createDashboard();
  const record = path.join(dash.runDir, 'server.json');
  let listening;
  try {
    listening = await dash.start(args.port);
  } catch (err) {
    process.stderr.write(`fm-dashboard: cannot listen on 127.0.0.1:${args.port}: ${err.message}\n`);
    process.exit(1);
  }
  fs.mkdirSync(dash.runDir, { recursive: true });
  const tmp = `${record}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({
    schema: 'fm-dashboard-server.v1',
    pid: process.pid,
    port: listening,
    url: `http://127.0.0.1:${listening}/`,
    home: dash.dirs.home,
    started_at: new Date().toISOString(),
  })}\n`);
  fs.renameSync(tmp, record);
  process.stderr.write(`fm-dashboard: listening on http://127.0.0.1:${listening}/ (pid ${process.pid})\n`);
  const stop = async () => {
    try {
      const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
      if (rec.pid === process.pid) fs.rmSync(record, { force: true });
    } catch {
      // already gone
    }
    await dash.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', () => {});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
