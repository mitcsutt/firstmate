// The firstmate dashboard page. bin/fm-dashboard.mjs serves it and owns the
// HTTP surface; this script renders /api/state and its server-sent updates,
// one question at a time, and hands answers back through the POST routes.
// An answer waits GRACE ms on the page (undo) before it is sent; one that
// cannot be sent is kept in localStorage and goes out when the server is back.
(() => {
'use strict';

/* ================= basics ================= */
const NOW = () => Date.now();
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const GRACE = 4000;
const LATE_MS = 10 * MIN;
const HEAD = 60;
const EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_IN = 'cubic-bezier(0.4, 0, 1, 1)';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = () => document.documentElement.dataset.motion === 'reduced' || (document.documentElement.dataset.motion !== 'full' && matchMedia('(prefers-reduced-motion: reduce)').matches);
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false && kid !== '') el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const SVGNS = 'http://www.w3.org/2000/svg';
function ico(name, cls = '') {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('class', 'ico' + (cls ? ' ' + cls : ''));
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVGNS, 'use');
  u.setAttribute('href', '#i-' + name);
  s.append(u);
  return s;
}
function checkMark() {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'ico'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', 'm5 12.5 4.5 4.5L19 7.5');
  s.append(p); return s;
}
function ring(elapsedMs) {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('class', 'ring'); s.setAttribute('viewBox', '0 0 18 18'); s.setAttribute('aria-hidden', 'true');
  for (const c of ['bg', 'fg']) { const e = document.createElementNS(SVGNS, 'circle'); e.setAttribute('cx', '9'); e.setAttribute('cy', '9'); e.setAttribute('r', '7'); e.setAttribute('class', c); s.append(e); }
  s.lastChild.style.animationDelay = `-${Math.max(0, elapsedMs)}ms`;
  return s;
}

/* ================= time ================= */
const fTime = new Intl.DateTimeFormat('en-AU', { hour: 'numeric', minute: '2-digit', hour12: true });
const fDay = new Intl.DateTimeFormat('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
const fKey = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const time = (ms) => fTime.format(ms).replace(/\s*([ap])\.?\s?m\.?/i, (m, p) => ' ' + p.toLowerCase() + 'm');
const dayLabel = (ms) => fDay.format(ms).replace(',', '');
const dayKey = (ms) => fKey.format(ms);
const fWeek = new Intl.DateTimeFormat('en-AU', { weekday: 'short' });
function dur(ms) {
  const m = Math.round(Math.max(0, ms) / MIN);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm';
  const hrs = Math.floor(m / 60), mm = m % 60;
  if (hrs < 24) return mm ? `${hrs}h ${mm}m` : `${hrs}h`;
  const d = Math.floor(hrs / 24);
  return d === 1 ? '1 day' : d + ' days';
}
function ago(ms) { const d = dur(NOW() - ms); return d === 'just now' ? d : d + ' ago'; }
function when(ms) {
  const k = dayKey(ms);
  if (k === dayKey(NOW())) return time(ms);
  if (k === dayKey(NOW() - DAY)) return 'yesterday ' + time(ms);
  if (k === dayKey(NOW() + DAY)) return 'tomorrow ' + time(ms);
  return dayLabel(ms) + ', ' + time(ms);
}
// A local time dayOffset days from today, in this machine's zone (the server's too).
function atLocal(dayOffset, hh, mm) {
  const d = new Date(NOW());
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hh, mm, 0, 0);
  return d.getTime();
}

/* ================= words: voice, actors, links, rich text ================= */
// Link words are learned from the records themselves: a link labelled
// "api 1234" to github.com/o/acme-api/pull/1234 teaches that
// "api 14479" in text is a PR in that repo, and any */browse/KEY-1 link
// teaches where ticket keys go. Nothing about a team is built in.
const VOCAB = { repo: {}, short: {}, ticketBase: null, sig: '' };
function learnLinks(links) {
  for (const l of links || []) {
    const u = String(l && l.url || '');
    let m = u.match(/^(https:\/\/github\.com\/[^/]+\/([^/]+))\/pull\/(\d+)/);
    if (m) {
      const lab = String(l.label || '').match(/^([\w.-]+) #?(\d+)$/);
      if (lab && lab[2] === m[3] && lab[1].length <= 40) { VOCAB.repo[lab[1]] = m[1]; if (lab[1] !== m[2]) VOCAB.short[m[2]] = lab[1]; }
      if (!VOCAB.repo[m[2]]) VOCAB.repo[m[2]] = m[1];
    }
    m = u.match(/^(https?:\/\/[^\s]+\/browse\/)[A-Z][A-Z0-9]+-\d+$/);
    if (m && !VOCAB.ticketBase) VOCAB.ticketBase = m[1];
  }
}
function ghUrl(repo, n) { return VOCAB.repo[repo] ? `${VOCAB.repo[repo]}/pull/${n}` : null; }
function ticketUrl(key) { return VOCAB.ticketBase ? VOCAB.ticketBase + key : null; }
const CAPTAIN = /\bI \((?!firstmate\))[^)]+\)/gi;
function voice(s) {
  return (s || '').replace(/\bby (the )?captain\b/gi, 'by you').replace(/\bCaptain handles\b/g, 'You handle').replace(/\bcaptain's\b/gi, 'your')
    .replace(/\bI \(firstmate\)/g, 'I').replace(CAPTAIN, 'you').replace(/\bthe captain\b/gi, 'you')
    .replace(/\b(?:an? )?captain (calls?|decisions?|answers?|approvals?|review)\b/g, 'your $1')
    // "captain" naming a thing (the captain pane, captain-facing) stays as written.
    .replace(/\bcaptain\b(?!-|\s+(?:pane|surface|view|holds?|asks?|page|inbox|preferences?|channel|mode|role|session)\b)/g, 'you');
}
function third(v) {
  const irregular = { have: 'has', do: 'does', go: 'goes', am: 'is', are: 'is' };
  if (irregular[v]) return irregular[v];
  if (/(s|sh|ch|x|z)$/.test(v)) return v + 'es';
  if (/[^aeiou]y$/.test(v)) return v.slice(0, -1) + 'ies';
  return v + 's';
}
const LATER_VERBS = 'confirm|check|ask|tell|move|open|close|merge|post|delete|run|start|mark|link|update|report|request|draft|send|rebase|push|wait|stop|keep|add|remove|rerun|restart|schedule|pick|review|write|share|ping|watch|retry|clean|tag|comment|reply|note|file|record|land|deploy|test|track|leave|fix|build|make';
const laterVerbs = (s) => s.replace(new RegExp('\\b(then|and then|and) (' + LATER_VERBS + ')\\b(?![”"’])', 'g'), (m, c, v) => c + ' ' + third(v));
const fmSelf = (s) => laterVerbs(s).replace(/\bmyself\b/g, 'itself').replace(/\bI (\w+)/g, (m, v) => 'Firstmate ' + third(v)).replace(/\bI'll\b/g, 'Firstmate will');
function fixRest(s) { return s.replace(/\bI \(firstmate\) (\w+)/g, (m, v) => 'Firstmate ' + third(v)).replace(CAPTAIN, 'you').replace(/\bfirstmate\b/g, 'Firstmate'); }
function parseWho(detail) {
  let m; const d = detail || '';
  if ((m = d.match(/^I \(firstmate\)\s+(\S+)(.*)$/s))) return { who: 'firstmate', text: fmSelf(third(m[1]) + fixRest(m[2])) };
  if ((m = d.match(/^I \((?!firstmate\))[^)]+\)\s+(.*)$/is))) return { who: 'you', text: fixRest(' ' + m[1]).trim().replace(/\bI'm\b/g, "you're").replace(/\bmyself\b/g, 'yourself').replace(/\bmy\b/g, 'your').replace(/\bme\b/g, 'you') };
  // 'Nobody changes it; I (firstmate) explain…' still has Firstmate doing something, so Firstmate is the actor.
  if ((m = d.match(/^Nobody[^;]*;\s*I \(firstmate\)\s+(\S+)(.*)$/s))) return { who: 'firstmate', text: fmSelf(third(m[1]) + fixRest(m[2])).replace(/\.?$/, '.') + ' Nothing else changes.' };
  if ((m = d.match(/^Nobody\s+(.*)$/s))) return { who: 'nobody', text: fmSelf(fixRest(' ' + m[1]).trim()) };
  if (/^(Nothing changes|Also discard|Also )/.test(d)) return { who: d.startsWith('Nothing') ? 'nobody' : 'firstmate', text: d.startsWith('Nothing') ? 'acts. Nothing changes.' : fmSelf(d.replace(/^Also /, 'also ')) };
  if (/^I \w/.test(d)) return { who: 'you', text: d.replace(/^I /, '').replace(/\bmyself\b/g, 'yourself').replace(/\bmy\b/g, 'your') };
  return { who: null, text: d };
}
// fm-ask.v1 options may say who acts (firstmate, captain, nobody); older records only say it in the wording.
const WHO_FIELD = { firstmate: 'firstmate', captain: 'you', nobody: 'nobody' };
function whoOf(o) {
  if (!o) return { who: null, text: '' };
  const who = WHO_FIELD[o.who];
  if (!who) return parseWho(o.detail);
  const parsed = parseWho(o.detail);
  const text = parsed.who ? parsed.text : who === 'firstmate' ? fmSelf(fixRest(o.detail || '')) : fixRest(o.detail || '');
  return { who, text };
}
// Option labels are written in the answerer's voice ("You delete them" means Firstmate deletes them).
// When the actor is Firstmate, name it, so "You" only ever means the captain.
function normLabel(label, who) {
  let m;
  if (who === 'firstmate' && (m = label.match(/^You (\w+)(.*)$/))) return 'Firstmate ' + third(m[1]) + m[2];
  return label;
}
const WHO = { firstmate: 'Firstmate', you: 'You', nobody: 'Nobody' };
const WHO_ICO = { firstmate: 'wave', you: 'user', nobody: 'none' };
function actor(who, cls = '') { return h('b', { class: 'actor actor--' + who + (cls ? ' ' + cls : '') }, ico(WHO_ICO[who], 'ico--sm'), WHO[who]); }

function urlInfo(u) {
  let m;
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/))) return { kind: 'pr', label: `${VOCAB.short[m[1]] || m[1]} ${m[2]}` };
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/issues\/(\d+)/))) return { kind: 'link', label: `${VOCAB.short[m[1]] || m[1]} issue ${m[2]}` };
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/(?:blob|tree)\/[^/]+\/(?:.*\/)?([^/?#]+)/))) return { kind: 'link', label: `${VOCAB.short[m[1]] || m[1]} ${m[2]}` };
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/actions\/runs/))) return { kind: 'link', label: `${VOCAB.short[m[1]] || m[1]} CI run` };
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/settings/))) return { kind: 'link', label: `${VOCAB.short[m[1]] || m[1]} settings` };
  if ((m = u.match(/github\.com\/[^/]+\/([^/]+)\/commit\/([0-9a-f]{7})/))) return { kind: 'link', label: `commit ${m[2]}` };
  if ((m = u.match(/\/browse\/([A-Z]+-\d+)/))) return { kind: 'ticket', label: m[1] };
  if ((m = u.match(/(?:localhost|127\.0\.0\.1):(\d+)/))) return { kind: 'link', label: 'local page :' + m[1] };
  if (/loom\.com/.test(u)) return { kind: 'link', label: 'Loom video' };
  if (/claude\.ai\/artifact/.test(u)) return { kind: 'link', label: 'Claude page' };
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (S.internalHost && host === S.internalHost) return { kind: 'link', label: 'internal page' };
    return { kind: 'link', label: host.replace(/^www\./, '') };
  } catch { return { kind: 'link', label: 'link' }; }
}
const KIND_ICO = { pr: 'pr', ticket: 'ticket', file: 'file', link: 'link' };
function refChip(r) {
  if (!r.path && !r.url) return h('span', { class: 'ref ref--' + (r.kind || 'link') }, ico(KIND_ICO[r.kind] || 'link', 'ico--sm'), r.label);
  if (r.path) return h('button', { type: 'button', class: 'ref ref--file', title: r.path, onclick: () => openFile(r.path) }, ico('file', 'ico--sm'), r.label);
  const info = r.kind ? r : { ...urlInfo(r.url), label: r.label || urlInfo(r.url).label };
  const kind = r.kind || info.kind || (/github\.com\/.*\/pull\//.test(r.url) ? 'pr' : 'link');
  return h('a', { class: 'ref ref--' + kind, href: r.url, target: '_blank', rel: 'noopener' }, ico(KIND_ICO[kind] || 'link', 'ico--sm'), r.label || info.label, ico('ext', 'ext'));
}
// A bare 'PR 86' label hides the repo; the URL knows it.
function linkChip(l) { const info = urlInfo(l.url); const bare = !l.label || /^PRs? ?#?\d+$/i.test(l.label.trim()); return refChip({ kind: info.kind, label: info.kind === 'pr' && bare ? info.label : l.label || info.label, url: l.url }); }

// Local paths match bin/fm-dashboard.mjs LOCAL_PATH_RE, so the page only offers what the server will open.
const PATH_SRC = '(?<![\\w/.~:-])\\/(?:[\\w.@%+~-]+\\/)+[\\w.@%+~-]*[\\w@%+~-]';
let TOKEN = null;
function tokenRe() {
  const repos = Object.keys(VOCAB.repo).sort((a, b) => b.length - a.length).map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const sig = repos.join('|');
  if (TOKEN && VOCAB.sig === sig) return TOKEN;
  VOCAB.sig = sig;
  TOKEN = new RegExp('(https?:\\/\\/[^\\s)\\]>,]+[^\\s)\\]>,.;:\'"])|(' + PATH_SRC + ')|\\b((?!(?:SHA|ISO|UTF|RFC|AES|TLS|SSL|HTTP|CVE)-)[A-Z][A-Z0-9]{1,9}-\\d{3,7})\\b|\\b('
    + (sig || '(?!)') + ') #?([1-9]\\d{0,5})\\b(?![.,]\\d)|\\bPRs? #?([1-9]\\d{0,5})\\b(?![.,]\\d)|\\b(?=[0-9a-f]*\\d)(?=[0-9a-f]*[a-f])([0-9a-f]{7,40})\\b', 'g');
  return TOKEN;
}
// opts.dup: URLs already shown as chips, rendered as plain text so each link appears once.
// opts.repo: repo for a bare "PR 270". opts.sha: 'drop' strips commit hashes.
function inline(text, opts = {}) {
  const frag = document.createDocumentFragment();
  const dup = opts.dup || new Set();
  let last = 0, m, repo = opts.repo || null;
  const re = tokenRe();
  re.lastIndex = 0;
  const link = (url, label, title) => dup.has(url) ? h('span', { class: 'inline-dup' }, label) : h('a', { class: 'inline-ref', href: url, target: '_blank', rel: 'noopener', title }, label);
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    if (m[1]) frag.append(link(m[1], urlInfo(m[1]).label, m[1]));
    else if (m[2]) { const file = m[2], base = file.split('/').filter(Boolean).pop(); frag.append(h('button', { type: 'button', class: 'inline-file', title: file, onclick: () => openFile(file) }, ico('file', 'ico--xs'), base)); }
    else if (m[3]) frag.append(ticketUrl(m[3]) ? link(ticketUrl(m[3]), m[3]) : m[3]);
    else if (m[4]) { repo = m[4]; frag.append(link(ghUrl(m[4], m[5]), `${m[4]} ${m[5]}`)); }
    else if (m[6]) frag.append(repo && ghUrl(repo, m[6]) ? link(ghUrl(repo, m[6]), `${repo} ${m[6]}`) : m[0]);
    else if (m[7]) { if (opts.sha !== 'drop') frag.append(h('span', { class: 'sha', title: m[7] }, m[7].slice(0, 7))); }
    last = re.lastIndex;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}
function rich(text, opts) {
  const frag = document.createDocumentFragment();
  for (const block of text.split(/\n{2,}/)) {
    let ul = null, p = null;
    for (const line of block.split('\n')) {
      const b = line.match(/^\s*[-•*]\s+(.*)$/);
      if (b) { p = null; if (!ul) { ul = h('ul'); frag.append(ul); } ul.append(h('li', null, inline(b[1], opts))); }
      else if (line.trim()) { ul = null; if (!p) { p = h('p'); frag.append(p); } else p.append(h('br')); p.append(inline(line.trim(), opts)); }
    }
  }
  return frag;
}
function cleanContext(ctx) {
  return voice((ctx || '').replace(/\n*\s*Options:\s*\n(?:\s*\d+\.\s.*(?:\n|$))+\s*$/, '').trim());
}
// One cleaner for every worker note, used by every Done range.
function cleanReport(t) {
  return voice((t || '').replace(/^\[key=[^\]]+\]\s*/, '').replace(/^child (\S+) done:\s*/, '$1 finished: ')
    .replace(/\s*\b(mode|yolo|corr|seq|report|pr|head)=\S+/g, '').replace(/\s*\((?:via-helper|via helper)\)/g, '')
    .replace(/\bhead\s+[0-9a-f]{7,40}\b,?\s*/g, '').replace(/\.\.\.$/, '…').replace(/\s{2,}/g, ' ').replace(/\s+([,.;])/g, '$1').trim())
    .replace(/^[a-z](?=[a-z]*\s)/, (c) => c.toUpperCase());
}


/* ================= state ================= */
const S = {
  asks: [], drafts: {}, tray: [], snoozed: [], seq: 0, waits: [], backlog: [], done: [], recs: new Map(), snap: null,
  offline: false, offlineSince: 0, reconnecting: false, loaded: false,
  newIds: new Set(), queueOpen: false, trayOpen: false, trayDoneOpen: false, waitsOpen: false, openWaits: new Set(), waitLocal: {},
  drawer: null, moveNew: 0, soKeys: null,
  doneRange: 'today', doneOpen: new Set(), doneSig: '', blQuery: '', blProject: '', blOpenGroups: new Set(), blReceipts: [],
  sessionStart: NOW(), session: [], view: 'now', mode: 'focus', settling: false, halfway: null, away: false, requests: {},
};
let timers = [];
function later(fn, ms) { const t = setTimeout(() => { timers = timers.filter((x) => x !== t); fn(); }, ms); timers.push(t); return t; }
const hardAsks = () => S.asks.filter((a) => !a.soft);
const softAsks = () => S.asks.filter((a) => a.soft);
function addAsk(a, at) {
  if (at != null) { S.asks.splice(Math.min(at, S.asks.length), 0, a); return; }
  if (a.soft) { S.asks.push(a); return; }
  const i = S.asks.findIndex((x) => x.soft);
  i < 0 ? S.asks.push(a) : S.asks.splice(i, 0, a);
}
const cur = () => S.asks.find((a) => a.id === S.curId) || null;
const activeTray = () => S.tray.filter((t) => t.stage !== 'undone');

/* ================= records -> page objects ================= */
function normOpts(opts) { return (opts || []).map((o) => ({ ...o, raw: o.label, label: normLabel(o.label, whoOf(o).who) })); }
const isOpen = FmOrder.isOpen;
// A command ask shown as a do-this card words its terminal answers like the action form; the stored label is still what is sent.
function doThisOpts(r, opts) {
  if (r.kind !== 'command' || !FmOrder.isDoThis(r)) return opts;
  const word = (o) => (/^(i ran it|ran it|done)\b/i.test(o.raw) ? 'Done' : /^(don[’']?t run|do not run|not running)/i.test(o.raw) ? 'Could not do it' : null);
  return opts.map((o) => ({ ...o, label: word(o) || o.label }));
}
function askFrom(r) {
  return {
    id: r.id, kind: r.kind, title: voice(r.title), links: r.links || [], chips: r.chips || [], since: r.since, context: r.context,
    options: doThisOpts(r, normOpts(r.options)), command: r.command, expect: r.expect || null, place: r.place || null, steps: r.steps || [], created: Date.parse(r.created_at), checkedAt: r.checked_at ? Date.parse(r.checked_at) : null,
    revision: r.revision, task: r.task || null, outcome: r.outcome || null, multi: Boolean(r.multi),
  };
}
function splitNames(s) { return String(s || '').split(/\s*(?:,|&|\+|\band\b)\s*/).map((x) => x.trim()).filter(Boolean); }
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// "acme-infra 5678 waiting on Carol to merge" splits into head "acme-infra 5678" and act "to merge".
function waitingSplit(text, who) {
  if (!who.length) return null;
  const names = who.map(reEsc).join('|');
  const m = new RegExp(`^(.*?)[\\s,;:-]*\\b(?:is\\s+|still\\s+)?waiting (?:on|for) (?:(?:${names})(?=[\\s,.;]|$)(?:,\\s*|\\s+and\\s+)?)+(.*)$`, 'i').exec(text);
  return m ? { head: m[1].trim(), act: m[2].trim().replace(/[.;,\s]+$/, '') } : null;
}
const REF_RE = /^(?:[\w.-]+ #?\d+|[A-Z][A-Z0-9]+-\d+)$/;
// What a wait is about, worded the same way on every row: "Node pool change on acme-infra 5678".
function waitSubject(title, who) {
  const t0 = voice(title || '').trim();
  let t = t0;
  const w = waitingSplit(t, who);
  if (w) t = /^to\s/i.test(w.act) ? [w.act.replace(/^to\s+/i, ''), w.head].filter(Boolean).join(' ') : w.head + (w.act ? ` (${w.act})` : '');
  else {
    const m = /^([^:]{1,60}):\s+(.+)$/.exec(t);
    if (m) {
      let rest = m[2];
      for (const n of who) rest = rest.replace(new RegExp('^' + reEsc(n) + '(?:,| and)?\\s+', 'i'), '');
      rest = rest.replace(/^to\s+/i, '');
      t = REF_RE.test(m[1].trim()) ? `${rest} on ${m[1].trim()}` : `${m[1]}: ${rest}`;
    }
    for (const n of who) t = t.replace(new RegExp('^' + reEsc(n) + '(?:,| and)?\\s+(?:to\\s+)?', 'i'), '');
  }
  return cap(t.replace(/[.\s]+$/, '') || t0);
}
// A hold "approved, waiting on Carol to merge" waiting on Carol reads "Carol to merge (approved)".
function personLine(who, text) {
  const names = cap(andList(who));
  if (!text) return names;
  const s = waitingSplit(text, who);
  if (!s || (!s.act && !s.head)) return `${names}: ${text}`;
  return names + (s.act ? ' ' + s.act : '') + (s.head ? ` (${s.head})` : '');
}
function waitFrom(r) {
  const who = splitNames(r.waiting_on);
  return { id: r.id, who: who.length ? who : ['Someone'], what: waitSubject(r.title, who), refs: r.links || [], facts: (r.chips || []).map((c) => ['', c]),
    since: Date.parse(r.created_at), checked: r.checked_at ? Date.parse(r.checked_at) : null, context: voice(r.context || ''), next: voice(r.next || ''), task: r.id, request: r.request || null };
}
function holdWait(c) {
  const who = splitNames(c.waiting_on);
  return { id: 'hold-' + c.key, who: who.length ? who : ['Someone'], what: waitSubject(c.title, who), refs: c.links || [], facts: [],
    since: Date.parse(c.asked) || NOW(), checked: null, context: voice(c.detail || ''), next: '', task: c.id || String(c.key || '').replace(/^\(main\)\//, ''), request: c.request || null };
}
function refFrom(l) {
  if (l.path) return { kind: 'file', label: l.path.split('/').filter(Boolean).pop(), path: l.path };
  if (l.ticket) return { kind: 'ticket', label: l.ticket, url: ticketUrl(l.ticket) };
  const info = urlInfo(l.url);
  return { kind: info.kind, label: l.label && !/^PRs? ?#?\d+$/i.test(l.label) ? l.label : info.label, url: l.url };
}
function andList(xs) { return xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; }
function ageOf(ms) { const k = dayKey(ms); return k === dayKey(NOW()) ? 'today' : k === dayKey(NOW() - DAY) ? 'yesterday' : dayLabel(ms); }
function itemFrom(i, prev) {
  const w = i.waiting_on || null;
  const state = i.state === 'in_flight' ? 'flight' : i.state === 'held' || (w && w.kind === 'captain') ? 'held' : 'queued';
  const lines = [];
  let gate = null, dated = null;
  if (w && w.kind === 'captain') lines.push(['Waiting on', 'You' + (w.text ? ': ' + voice(w.text) : ', for a call.')]);
  else if (w && w.kind === 'date') { dated = Date.parse(w.until + (w.until.length === 10 ? 'T09:00:00' : '')) || null; lines.push(['Waiting on', `A date: ${dated ? dayLabel(dated) : w.until}` + (w.text ? `, ${voice(w.text)}` : '')]); }
  else if (w && w.kind === 'person') lines.push(['Waiting on', personLine(splitNames(w.who), voice(w.text || ''))]);
  else if (w && w.kind === 'work') { const names = andList(w.items.map((x) => x.title || x.id)); gate = 'Starts after ' + names + '.'; lines.push(['Waiting on', 'Other work: ' + names]); }
  else if (w && w.text) lines.push(['Waiting on', voice(w.text)]);
  const created = i.created ? Date.parse(i.created.length === 10 ? i.created + 'T12:00:00' : i.created) : null;
  const qAsk = S.asks.find((a) => a.task === i.id) || null;
  if (qAsk && state === 'held') {
    const at = lines.findIndex(([k]) => k === 'Waiting on');
    const ready = ['Waiting on', `You. The question is ready in Now (${qAsk.id}).`];
    if (at < 0) lines.unshift(ready); else lines[at] = ready;
  }
  const fl = i.fields || null;
  if (fl) {
    const keep = lines.filter(([k]) => k !== 'Waiting on' || !fl.waiting_on || qAsk || (w && w.kind === 'work'));
    lines.length = 0;
    if (fl.waiting_on && !qAsk && !(w && w.kind === 'work')) lines.push(['Waiting on', voice(fl.waiting_on)]);
    lines.push(...keep);
    if (fl.then) lines.push(['Then', voice(fl.then)]);
  }
  const updated = fl && fl.updated ? Date.parse(fl.updated + 'T12:00:00') : null;
  const work = i.work ? {
    ...i.work, verb: i.work.verb || 'start', sentAt: Date.parse(i.work.at), acked: !!i.work.acknowledged,
    stage: (i.work.verb === 'decide' && qAsk) ? 'ready' : i.work.acknowledged ? 'seen' : NOW() - Date.parse(i.work.at) > LATE_MS ? 'late' : 'sent',
  } : null;
  return {
    id: i.id, state, kind: i.kind, owner: i.owner, project: i.project || i.repo || (i.owner ? i.owner + ' home' : null),
    title: voice(i.headline || i.title), full: i.title, summary: i.summary ? voice(i.summary) : null, lines, fields: fl, updated, gate, dated, person: !!(w && w.kind === 'person'),
    blockers: w && w.kind === 'work' ? w.items : null, question: i.question || null, qAsk: qAsk ? qAsk.id : null,
    refs: (i.links || []).map(refFrom), created, age: state === 'flight' ? 'being worked on' : created ? 'added ' + ageOf(created) : '',
    old: (updated || created) ? NOW() - (updated || created) > 14 * DAY : false, work: state === 'flight' ? null : work, wasWork: prev && (prev.work || prev.wasWork) || null,
    startNote: prev ? prev.startNote : '',
  };
}

/* ================= talking to the server ================= */
async function post(path, body, { keepalive = false } = {}) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive });
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  return { ok: res.ok, status: res.status, body: data };
}
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem('fm-dash-' + k)); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fm-dash-' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
// Answers that could not be sent survive a reload and go out when the server is back.
function keepHeld() {
  store.set('held', S.tray.filter((t) => t.stage === 'held').map((t) => ({ id: t.id, revision: t.revision, action: t.action, raw: t.raw, choice: t.choice, choices: t.choices, note: t.note, title: t.title, at: t.at })));
}
let draftTimer = 0;
function saveDrafts() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const keep = {};
    for (const [id, d] of Object.entries(S.drafts)) if (d.choice || (d.note || '').trim()) keep[id] = { choice: d.choice, choices: d.choices, note: d.note };
    store.set('drafts', keep);
  }, 300);
}
function friendly(reason, status) {
  if (status === 409 && /changed since/.test(reason)) return 'The question changed after you sent, so your answer wasn’t used.';
  if (status === 409 && /already (answered|closed)/.test(reason)) return 'It was already answered, probably in the terminal.';
  return noFlags(reason.replace(/^firstmate did not receive it: /, 'Firstmate didn’t receive it: '));
}
// A server reason written for the terminal can name a command-line flag; the page never shows one.
const noFlags = (s) => s.replace(/\s*\([^()]*--[a-z][\w-]*[^()]*\)/gi, '').replace(/\s*--[a-z][\w-]*(\s+<[^>]*>)?/gi, '');
async function deliver(it, { keepalive = false } = {}) {
  it.stage = 'sending';
  let res;
  try {
    res = await post('/api/answer', { id: it.id, revision: it.revision, action: it.action, choice: it.action === 'answer' && !it.choices ? it.raw || '' : '', ...(it.action === 'answer' && it.choices ? { choices: it.choices } : {}), note: it.action === 'answer' ? it.note || '' : '' }, { keepalive });
  } catch {
    if (keepalive) return;
    it.stage = 'held'; keepHeld();
    if (!S.offline) setOffline(true);
    renderTray(); renderDock(); renderBanner();
    return;
  }
  if (res.ok) {
    it.stage = 'sent'; it.sentAt = NOW(); keepHeld();
    delete S.drafts[it.id]; saveDrafts();
    const rc = $(`.receipt[data-k="${it.key}"]`);
    if (rc) { const w = $('.receipt__wait', rc); if (w) w.textContent = 'Sent'; $('.btn', rc)?.remove(); }
    if (res.body.warning) toast(res.body.warning, { tone: 'warn', sticky: true });
    renderTray(); renderDock();
    return;
  }
  keepHeld();
  failAnswer(it, friendly(String(res.body.error || `the server answered ${res.status}`), res.status));
}
function flushHeld() {
  const held = S.tray.filter((t) => t.stage === 'held');
  held.forEach((t, i) => later(() => deliver(t), 250 * i));
  return held.length;
}
// Closing or hiding the tab never loses an answer still inside its undo window.
function flushGrace() {
  for (const it of S.tray) if (it.stage === 'grace') { it.stage = 'sending'; deliver(it, { keepalive: true }); }
}
addEventListener('pagehide', flushGrace);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { flushGrace(); store.set('seen', NOW()); } else checkAway(); });

/* ================= the snapshot ================= */
function trayFrom(r) {
  const a = askFrom(r);
  const ans = r.answer;
  const multi = Array.isArray(ans.choices) && ans.choices.length;
  return { key: ++S.seq, id: r.id, ask: a, index: 0, title: a.title, action: ans.action, choice: multi ? ans.choices.join('; ') : ans.action === 'answer' && ans.choice ? normLabel(ans.choice, whoOf(a.options.find((o) => o.raw === ans.choice)).who) : null,
    choices: multi ? ans.choices : undefined, raw: multi ? null : ans.choice, note: ans.note || '', via: ans.via, at: Date.parse(ans.at) || NOW(), stage: 'sent', sentAt: Date.parse(ans.at) || NOW(), fresh: false };
}
const RANK = { grace: 0, held: 0, sending: 1, sent: 2, seen: 3, done: 4 };
function syncTray(snap) {
  const today = dayKey(NOW());
  for (const r of snap.asks) {
    if (!r.answer || r.answer.action === 'later' || r.kind === 'wait') continue;
    if (r.status !== 'answered' && r.status !== 'closed') continue;
    if (r.status === 'closed' && dayKey(Date.parse(r.answer.at || r.closed_at)) !== today) continue;
    let it = S.tray.find((t) => t.id === r.id && t.stage !== 'undone' && t.stage !== 'failed');
    if (!it) {
      if (S.tray.some((t) => t.id === r.id && t.stage === 'failed')) S.tray = S.tray.filter((t) => t.id !== r.id);
      it = trayFrom(r);
      const at = S.tray.findIndex((t) => t.at < it.at);
      at < 0 ? S.tray.push(it) : S.tray.splice(at, 0, it);
      if (S.loaded && r.answer.via !== 'dashboard') it.fresh = true;
    }
    const elsewhere = r.answer.via !== 'dashboard';
    // An answer still on its way from this page is not the one given elsewhere: the server's refusal settles it.
    if (elsewhere && RANK[it.stage] <= RANK.sending) continue;
    const stage = r.status === 'closed' ? 'done' : r.acknowledged || elsewhere ? 'seen' : 'sent';
    if (RANK[stage] > (RANK[it.stage] ?? 0)) {
      it.stage = stage;
      if (stage === 'done') it.outcome = outcomeFor(it, r);
      if (S.loaded && stage === 'seen' && !elsewhere) announce(`Firstmate has your answer to ${it.id}.`);
    }
  }
}
function syncAsks(snap, first, held = false) {
  let waiting = 0;
  const recs = S.recs;
  const pending = new Set(S.tray.filter((t) => RANK[t.stage] <= 1).map((t) => t.id));
  for (const a of [...S.asks]) {
    const r = recs.get(a.id);
    if (r && isOpen(r)) { if (r.revision !== a.revision) updateAsk(a, r); continue; }
    if (held) { waiting++; continue; }
    leftElsewhere(a, r);
  }
  const byId = new Map(snap.asks.map((r) => [r.id, r]));
  const fresh = FmOrder.nowOrder(snap.asks).map((id) => byId.get(id)).filter((r) => !pending.has(r.id) && !S.asks.some((a) => a.id === r.id) && !S.snoozed.some((s) => s.pending && s.ask.id === r.id));
  const seen = store.get('seen', 0);
  if (held) waiting += fresh.length;
  for (const r of held ? [] : fresh) {
    const a = askFrom(r);
    if (first) {
      addAsk(a); S.session.push(a.id);
      if (seen && a.created > seen) S.newIds.add(a.id);
    } else arrive(a, { back: r.status === 'sleeping' });
  }
  if (first) S.curId = hardAsks()[0]?.id || null;
  S.moveNew = waiting;
  const local = S.snoozed.filter((s) => s.pending);
  S.snoozed = [...local, ...snap.asks.filter((r) => r.status === 'sleeping' && !r.awake && FmOrder.sectionOf(r) === 'answer' && !local.some((s) => s.ask.id === r.id))
    .map((r) => ({ ask: askFrom(r), until: Date.parse(r.until), index: 0 }))];
}
// Firstmate changed a question that is on the page: keep the draft, mark what is new, never rebuild it silently.
function updateAsk(a, r) {
  const old = new Set(a.options.map((o) => o.raw));
  const n = askFrom(r);
  n.options.forEach((o) => { if (old.size && !old.has(o.raw)) o._new = true; });
  const d = S.drafts[a.id];
  if (d && n.multi) { d.choices = d.choices || []; d.choices = d.choices.filter((c) => n.options.some((o) => o.label === c)); d.choice = d.choices.join('; ') || null; }
  else if (d && d.choice && !n.options.some((o) => o.label === d.choice)) d.choice = null;
  const hadDraft = d && (d.choice || (d.note || '').trim());
  Object.assign(a, n, { failed: a.failed });
  const el = cardFor(a.id);
  if (!el) return;
  if (S.settling) { later(() => { if (S.asks.includes(a)) updateAsk(a, S.recs.get(a.id) || r); }, 600); return; }
  const fresh = card(a);
  keepFocus($('#stage'), () => el.replaceWith(fresh), () => $('.q__title', fresh));
  const added = $$('.opt--new', fresh);
  if (!reduced()) added.forEach((b) => { expand(b, { duration: 240 }); b.animate([{ boxShadow: '0 0 0 2px var(--accent-line)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 1600, delay: 240, easing: 'ease-out' }); });
  if (hadDraft || added.length) {
    const strip = h('div', { class: 'strip strip--warn', role: 'alert' }, ico('alert'), h('div', { class: 'strip__body' },
      h('b', null, 'Firstmate updated this question while you had it open.'), h('div', null, (added.length ? 'New options are marked New. ' : '') + (hadDraft ? 'Your pick and note are still here; check them, then send.' : 'Nothing was sent.'))));
    $('.q__strip', fresh).append(strip);
    expand(strip);
    announce('Firstmate updated this question. Your pick and note are kept.');
  }
}
// Answered or withdrawn somewhere else (usually the terminal): the same hand-off exit, no hanging card.
function leftElsewhere(a, r) {
  const lane = hardAsks();
  const li = lane.indexOf(a);
  const next = lane[li + 1] || (S.mode === 'focus' ? lane[li - 1] : null) || null;
  S.asks = S.asks.filter((x) => x !== a);
  S.newIds.delete(a.id);
  const how = r && r.status === 'sleeping' ? 'snoozed' : r && r.answer ? 'answered' : 'withdrawn';
  if (S.mode === 'all') leaveAll(a, null, 'elsewhere', { how }, next);
  else if (S.curId === a.id) { S.curId = next?.id || null; swapStage(1, { fresh: !next, focus: false }); }
  const what = how === 'snoozed' ? 'was snoozed in the terminal' : how === 'answered' ? 'was answered in the terminal' : 'no longer needs you';
  toast(`${a.id} ${what}.`, { silent: false });
}
function syncWaits(snap) {
  S.waits = [...snap.asks.filter((r) => r.kind === 'wait' && r.status !== 'closed').map(waitFrom), ...(snap.waiting_holds || []).map(holdWait)].sort((a, b) => a.since - b.since);
}
function syncBacklog(snap) {
  const prev = new Map(S.backlog.map((it) => [it.id, it]));
  const items = (snap.backlog.items || []).map((i) => itemFrom(i, prev.get(i.id)));
  for (const it of items) {
    const p = prev.get(it.id);
    if (S.loaded && p && p.state !== 'flight' && it.state === 'flight' && (p.work || p.wasWork)) later(() => workerStarted(it, p), 0);
  }
  S.backlog = items;
  S.backlogError = snap.backlog.available ? null : snap.backlog.error;
}
function sync(snap) {
  const first = !S.loaded;
  S.snap = snap;
  S.internalHost = (snap.sources && snap.sources.internal_host) || '';
  S.draftsOn = Boolean(snap.sources && snap.sources.drafts === 'on');
  S.recs = new Map(snap.asks.map((r) => [r.id, r]));
  learnLinks(snap.asks.flatMap((r) => r.links || []));
  learnLinks(snap.done.filter((d) => d.url).map((d) => ({ url: d.url, label: d.source === 'github' ? d.title.split(':')[0] : null })));
  learnLinks((snap.waiting_holds || []).flatMap((c) => c.links || []));
  if (first) {
    const drafts = store.get('drafts', {});
    for (const [id, d] of Object.entries(drafts)) S.drafts[id] = { choice: d.choice || null, choices: d.choices || [], note: d.note || '' };
    for (const k of store.get('held', [])) {
      if (!S.recs.has(k.id)) continue;
      S.tray.push({ key: ++S.seq, id: k.id, ask: askFrom(S.recs.get(k.id)), index: 0, title: k.title, action: k.action, choice: k.choice, choices: k.choices, raw: k.raw, note: k.note, revision: k.revision, at: k.at, stage: 'held', fresh: false });
    }
  }
  syncTray(snap);
  const held = !first && moveHold.on();
  syncAsks(snap, first, held);
  syncWaits(snap);
  syncBacklog(snap);
  S.done = snap.done || [];
  window.FmFleet.update(snap.fleet || null);
  S.loaded = true;
  if (first) {
    renderAll();
    if (S.tray.some((t) => t.stage === 'held')) { const n = flushHeld(); if (n) toast(`${plural(n, 'kept answer')} sent to Firstmate.`); }
    checkAway(true);
    deepLink();
    return;
  }
  renderHeader(); renderNowHead(); renderQueue(); renderSignoff({ held }); renderRail(); renderBacklog(); renderBridge({ live: true });
  renderMoveNew(); keepBox();
  const sig = JSON.stringify([snap.done.length, snap.done[0]?.at, S.tray.map((t) => t.stage).join()]);
  if (sig !== S.doneSig) { S.doneSig = sig; renderDone(); } else renderDoneRail();
}
let events = null, downTimer = 0;
function connect() {
  events = new EventSource('/api/events');
  // The server asks for a retry every 2 s, so the 3 s timer starts on the first
  // error and is not pushed back by the retries that follow.
  const up = () => { clearTimeout(downTimer); downTimer = 0; if (S.offline) setOffline(false); };
  events.addEventListener('state', (e) => {
    up();
    try { sync(JSON.parse(e.data)); } catch (err) { setTimeout(() => { throw err; }); }
  });
  events.onopen = up;
  events.onerror = () => {
    if (downTimer) return;
    downTimer = setTimeout(() => { downTimer = 0; if (events.readyState !== EventSource.OPEN && !S.offline) setOffline(true); }, 3000);
  };
}

/* ================= render helpers: keyed lists, focus that never falls to <body> ================= */
// Reuse a child whose key and signature are unchanged (keeps typed text, open boxes, running animations).
function reconcile(parent, items, keyOf, sigOf, make) {
  const old = new Map([...parent.children].filter((el) => el.dataset.key).map((el) => [el.dataset.key, el]));
  const out = [];
  for (const it of items) {
    const k = String(keyOf(it)), sig = sigOf(it);
    let el = old.get(k);
    if (!el || el.dataset.sig !== sig) {
      const n = make(it); n.dataset.key = k; n.dataset.sig = sig;
      if (el) { const f = el.contains(document.activeElement) ? focusPath(document.activeElement, el) : null; el.replaceWith(n); if (f) restoreFocus(n, f); }
      n._isNew = !el; el = n;
    } else el._isNew = false;
    out.push(el); old.delete(k);
  }
  old.forEach((el) => el.remove());
  out.forEach((el, i) => { if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null); });
  return out;
}
function focusPath(a, host) { return a === host ? ':scope' : a.id ? '#' + CSS.escape(a.id) : a.dataset.f ? `[data-f="${a.dataset.f}"]` : a.tagName.toLowerCase() + (a.classList[0] ? '.' + a.classList[0] : ''); }
function restoreFocus(host, sel) { const t = sel === ':scope' ? host : host.querySelector(sel); (t || host).focus?.({ preventScroll: true }); }
// Run fn (which may rebuild root); if focus was inside root and got lost, put it back on the same control or its row.
function keepFocus(root, fn, fallback) {
  const a = document.activeElement;
  const inside = a && a !== document.body && root.contains(a);
  const host = inside ? a.closest('[data-key]') : null;
  const key = host?.dataset.key, sel = inside && host ? focusPath(a, host) : null;
  const caret = inside && a.matches('input[type="text"], textarea') ? [a.selectionStart, a.selectionEnd] : null;
  fn();
  const now = document.activeElement;
  if (!inside || (now && now !== document.body && document.contains(now))) return;
  const nh = key && root.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (nh) { if (!nh.hasAttribute('tabindex') && !nh.matches('button, a, input, textarea, select')) nh.tabIndex = -1; restoreFocus(nh, sel); if (caret) document.activeElement.setSelectionRange?.(...caret); return; }
  (typeof fallback === 'function' ? fallback() : fallback)?.focus?.({ preventScroll: true });
}
// Keep what the reader is looking at in place when content above it changes.
function keepAnchor(root, fn) {
  if (root.hidden) { fn(); return; }
  const cands = $$('[data-key]', root).filter((el) => { const r = el.getBoundingClientRect(); return r.height && r.bottom > HEAD + 4; });
  const anchor = cands[0]; const key = anchor?.dataset.key; const top0 = anchor?.getBoundingClientRect().top;
  fn();
  if (!key) return;
  const n = root.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (n) { const d = n.getBoundingClientRect().top - top0; if (Math.abs(d) > 1) scrollBy({ top: d, behavior: 'instant' }); }
}

/* ================= render: shell ================= */
function renderAll() { renderHeader(); renderNow(); renderSignoff(); renderRail(); renderBacklog(); renderDone(); renderBridge(); }

function renderHeader() {
  const n = hardAsks().length;
  setCount('#c-now', n, n > 0);
  setCount('#c-backlog', S.backlog.length, false);
  setCount('#c-done', doneTodayCount(), false);
  document.title = n ? `(${n}) Firstmate` : 'Firstmate';
  favicon(n);
  $('#clock').replaceChildren(h('span', { class: 'clock__d' }, dayLabel(NOW()) + ' · '), h('b', null, time(NOW())));
  const live = $('#live');
  live.dataset.state = S.offline ? 'offline' : S.reconnecting ? 'reconnecting' : 'live';
  $('#liveLabel').textContent = S.offline ? 'Offline' : S.reconnecting ? 'Reconnecting' : 'Live';
  live.title = S.offline ? `No answer from Firstmate’s server since ${time(S.offlineSince)}` : 'Connected to Firstmate. Updates arrive by themselves.';
}
function setCount(sel, n, hot) {
  const el = $(sel);
  const prev = el.textContent;
  el.textContent = n;
  el.classList.toggle('count--hot', !!hot);
  el.parentElement.setAttribute('aria-label', el.parentElement.firstChild.textContent.trim() + ', ' + n);
  if (prev !== String(n) && prev !== '' && !reduced()) el.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.1)' }, { transform: 'scale(1)' }], { duration: 260, easing: EASE });
}

/* ================= render: Now ================= */
function renderNow() {
  renderNowHead();
  renderBanner();
  const stage = $('#stage');
  if (S.mode === 'all') {
    const hard = hardAsks(), soft = softAsks();
    const kids = hard.map(card);
    if (!hard.length) kids.push(clearEl(false));
    if (soft.length) kids.push(softDivider(soft.length), ...soft.map(card));
    stage.replaceChildren(...kids);
  } else stage.replaceChildren(cur() ? card(cur()) : clearEl(false));
  renderQueue();
  renderLater();
}
function softDivider(n) { return h('div', { class: 'softdiv', id: 'softdiv' }, ico('layers', 'ico--sm'), h('b', null, 'When you have time'), h('span', null, `${plural(n, 'call')} from the backlog. Nothing is blocked on them.`)); }
function renderNowHead() {
  const hard = hardAsks(), n = hard.length, s = softAsks().length;
  const oldest = hard.reduce((m, a) => Math.min(m, a.created), Infinity);
  const onSoft = S.mode === 'focus' && cur()?.soft;
  $('#nowMain').classList.toggle('is-clear', !n && !onSoft);
  $('#nowTitle').textContent = onSoft ? 'Backlog calls' : n ? `${n} need${n === 1 ? 's' : ''} your answer` : sessionCleared() ? 'All clear' : 'Nothing needs your answer';
  const sub = [];
  if (onSoft) sub.push(`${s} left · when you have time`);
  else if (n) sub.push(`oldest waiting ${dur(NOW() - oldest)}`);
  if (n && !foldOf('sec:questions')) sub.unshift('folded');
  if (!onSoft && s) sub.push(`${plural(s, 'backlog call')} for later`);
  $('#nowSub').textContent = sub.join(' · ');
  const prog = $('#progress');
  const ids = S.session;
  const shown = ids.slice(0, 12);
  const have = new Map($$('.progress__dot', prog).map((d) => [d.dataset.id, d]));
  const more = $('.progress__more', prog) || h('span', { class: 'progress__more' });
  shown.forEach((id) => { if (!have.has(id)) { const d = h('span', { class: 'progress__dot', 'data-id': id }); prog.insertBefore(d, more.isConnected ? more : null); have.set(id, d); } });
  const snz = new Set(S.snoozed.map((x) => x.ask.id));
  let answered = 0;
  for (const id of ids) if (!S.asks.some((a) => a.id === id) && !snz.has(id)) answered++;
  have.forEach((d, id) => {
    const gone = !S.asks.some((a) => a.id === id);
    d.className = 'progress__dot' + (gone ? (snz.has(id) ? ' is-snz' : ' is-done') : id === S.curId && S.mode === 'focus' ? ' is-now' : '');
  });
  more.textContent = ids.length > 12 ? '+' + (ids.length - 12) : '';
  if (!more.isConnected) prog.append(more);
  prog.hidden = ids.length < 2 || onSoft;
  prog.setAttribute('role', 'img');
  prog.setAttribute('aria-label', `${answered} of ${ids.length} answered${snz.size ? `, ${snz.size} snoozed` : ''}`);
  $$('.seg [data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === S.mode)));
}
function renderBanner() {
  const b = $('#offlineBanner');
  if (!S.offline) { b.hidden = true; b.replaceChildren(); return; }
  b.hidden = false;
  const kept = S.tray.filter((t) => t.stage === 'held').length;
  b.replaceChildren(h('div', { class: 'banner' }, ico('off'), h('div', { class: 'strip__body' },
    h('b', null, `Firstmate’s server isn’t answering (since ${time(S.offlineSince)}).`),
    h('div', null, 'Keep going. Answers you send now are kept on this page, even if you reload, and go out by themselves when it’s back.'),
    h('div', { class: 'strip__actions' }, h('button', { type: 'button', class: 'btn btn--sm', disabled: kept ? null : true, onclick: copyKept }, ico('copy', 'ico--sm'), kept ? `Copy ${plural(kept, 'kept answer')} for the terminal` : 'Nothing kept yet')))));
}
function copyKept() {
  const txt = S.tray.filter((t) => t.stage === 'held').map((t) => `${t.id}: ${t.choice || ''}${t.note ? ' (note: ' + t.note + ')' : ''}`).join('\n');
  copy(txt); toast('Copied. Paste it into the Firstmate terminal.');
}

// Every question that was waiting when you sat down has been answered or snoozed.
function sessionCleared() { return !hardAsks().length && S.session.length > 0; }
function clearEl(fresh) {
  const done = fresh || sessionCleared();
  const handled = S.session.length;
  const mins = Math.max(1, Math.round((NOW() - S.sessionStart) / MIN));
  const note = done ? `you answered ${plural(handled, 'question')} in ${plural(mins, 'minute')}` : 'nothing is blocked on you';
  return h('div', { class: 'q clear clear--line' + (fresh && !reduced() ? ' is-fresh' : ''), id: 'clearCard' },
    h('span', { class: 'clear__mark' }, checkMark()),
    h('h2', { class: 'clear__t', tabindex: '-1', id: 'clearTitle' }, done ? 'All clear' : 'Nothing needs your answer'),
    h('span', { class: 'clear__s' }, note));
}
// Backlog calls and items waiting on a call close Your move as one last group, in the same card
// shape as the rest. Work handed to Firstmate and waits live in the pane's footer drawer instead.
function renderLater() {
  const more = $('#clearMore');
  const soft = S.mode === 'focus' && !cur()?.soft ? softAsks() : [];
  const callItems = S.backlog.filter((it) => groupOf(it) === 'call'), calls = callItems.length;
  const oldest = (list) => Math.min(...list.map((x) => x.created).filter(Number.isFinite));
  const cards = [];
  const laterCard = (id, title, at, label, fn) => h('article', { class: 'so so--later', id, 'data-open': 'false' }, h('div', { class: 'so__head' },
    h('span', { class: 'kind kind--soft' }, ico('layers', 'ico--sm'), h('span', { class: 'kind__w' }, 'Backlog')),
    h('h3', { class: 'so__t', title }, title), h('span', { class: 'grow' }), h('span', { class: 'so__meta' }, 'no rush'), soAgo(at, 'oldest added'),
    h('button', { type: 'button', class: 'btn btn--sm btn--primary so__go', onclick: fn }, label)));
  if (soft.length) cards.push(laterCard('later-soft', `${plural(soft.length, 'backlog call')} when you have time`, oldest(soft), 'Go through them', startSoft));
  if (calls) cards.push(laterCard('later-calls', `${plural(calls, 'backlog item')} ${calls === 1 ? 'waits' : 'wait'} on your call`, oldest(callItems), 'See them', () => { setView('backlog'); later(() => $('#g-call')?.focus({ preventScroll: true }), 60); }));
  more.replaceChildren(...(cards.length ? [h('div', { class: 'qgroup', id: 'grp-later' }, h('div', { class: 'qgroup__h' }, h('h3', { class: 'qgroup__t' }, 'When you have time'), h('span', { class: 'count' }, cards.length)), cards)] : []));
  more.hidden = !cards.length;
}
function startSoft() {
  const a = softAsks()[0]; if (!a) return;
  if (S.mode === 'all') { $('#softdiv')?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); later(() => $('.q__title', cardFor(a.id))?.focus({ preventScroll: true }), 350); return; }
  goTo(a.id, 1);
}

function card(a) {
  const d = S.drafts[a.id] || (S.drafts[a.id] = { choice: null, choices: [], note: '' });
  const isDo = FmOrder.isDoThis(a);
  const isCmd = a.kind === 'command' && !isDo;
  const el = h('article', { class: 'q' + (S.newIds.has(a.id) ? ' is-new' : '') + (d.choice ? ' has-pick' : ''), 'data-id': a.id, 'aria-labelledby': 't-' + a.id });
  const kind = a.soft ? ['layers', 'Backlog call', ' kind--soft'] : isDo ? ['link', 'Do this in ' + doPlace(a), ' kind--action'] : isCmd ? ['term', 'Run a command', ' kind--command'] : ['decide', 'Your call', ''];
  el.append(h('div', { class: 'q__head' },
    h('span', { class: 'kind' + kind[2] }, ico(kind[0], 'ico--sm'), kind[1]),
    S.newIds.has(a.id) ? h('span', { class: 'tag tag--new' }, 'New') : null,
    h('span', { class: 'q__meta' }, a.soft ? 'no rush' : [h('span', { class: 'q__asked' }, 'asked '), h('span', { 'data-ago': a.created }, ago(a.created))], ' · ', h('span', { class: 'qid', title: 'Use this id in the terminal' }, a.id))));
  el.append(h('h2', { class: 'q__title', id: 't-' + a.id, tabindex: '-1' }, a.title));
  const urls = new Set(a.links.map((l) => l.url));
  if (a.links.length || a.chips.length || a.files?.length) el.append(h('div', { class: 'reflist q__refs' }, a.links.map(linkChip), (a.files || []).map(refChip), a.chips.map((c) => h('span', { class: 'fact' }, c))));
  if (a.since) el.append(checkLine(a, urls));
  el.append(h('div', { class: 'q__strip' }, a.failed ? h('div', { class: 'strip strip--warn' }, ico('alert'), h('div', { class: 'strip__body' },
    h('b', null, 'Your last answer didn’t go through, so nothing happened.'), h('div', null, a.failed.replace(/, so your answer wasn’t used\.$/, '.') + ' Your pick and note are still here. Check the options (the new one is marked), then send again.'))) : null));
  if (isCmd && a.command) el.append(cmdEl(a));
  if (isDo) el.append(doEl(a));
  const ctx = cleanContext(a.context);
  if (ctx) {
    const long = ctx.split('\n').filter((l) => l.trim()).length > 4 || ctx.length > 340;
    const box = h('div', { class: 'ctx' + (long ? ' ctx--clamped' : ''), id: 'ctx-' + a.id }, rich(ctx, { dup: urls }));
    if (long) ctxTabs(box, false);
    el.append(box);
    if (long) {
      const more = h('button', { type: 'button', class: 'linkbtn ctx__btn', 'aria-expanded': 'false', 'aria-controls': 'ctx-' + a.id }, 'Read the rest');
      more.onclick = () => toggleCtx(box, more);
      el.append(h('div', { class: 'ctx__more' }, more));
    } else {
      // A short context shows whole, except where a crowded move pane cuts it to one line; this control then reads the rest.
      const more = h('button', { type: 'button', class: 'linkbtn ctx__btn', 'aria-expanded': 'false', 'aria-controls': 'ctx-' + a.id }, 'Read the rest');
      more.onclick = () => { const on = box.classList.toggle('ctx--full'); more.setAttribute('aria-expanded', String(on)); more.textContent = on ? 'Show less' : 'Read the rest'; updateSoJump(); };
      el.append(h('div', { class: 'ctx__more ctx__more--fit' }, more));
    }
  }
  el.append(answerEl(a, d));
  return el;
}
function checkLine(a, urls) {
  const s = voice(a.since);
  const m = s.match(/^Checked live(?: just now)?:?\s*(.*)$/i);
  const p = h('p', { class: 'q__check' });
  const fill = () => {
    if (!m) { p.replaceChildren(ico('info', 'ico--sm'), h('span', null, h('b', null, 'What’s new: '), inline(s, { dup: urls }))); return; }
    const at = a.checkedAt || a.created;
    const age = dur(NOW() - at);
    p.classList.toggle('is-old', NOW() - at > HOUR);
    p.replaceChildren(ico('clock', 'ico--sm'), h('span', null,
      h('b', { 'data-checked': at }, age === 'just now' ? 'Checked just now' : `Checked ${age} ago`), ` (${time(at)}): `, inline(m[1], { dup: urls })));
  };
  fill();
  return p;
}
function doPlace(a) {
  if (a.place) return a.place;
  const u = (a.links[0] || {}).url;
  try { return u ? new URL(u).hostname.replace(/^www\./, '') : 'your browser'; } catch { return 'your browser'; }
}
function doEl(a) {
  const steps = a.steps.length ? a.steps : String(a.command || '').split('\n').map((t) => t.trim()).filter(Boolean);
  const link = a.links[0];
  const open = link ? h('a', { class: 'btn btn--sm btn--primary', href: link.url, target: '_blank', rel: 'noopener' }, 'Open ' + (link.label || doPlace(a)), ico('ext', 'ext')) : null;
  return h('div', { class: 'cmd cmd--do' }, h('div', { class: 'cmd__h' }, ico('link', 'ico--sm'), 'Do this in ' + doPlace(a), h('span', { class: 'grow' }), open),
    h('ol', { class: 'do__steps' }, steps.map((t) => h('li', null, t))));
}
function cmdEl(a) {
  const btn = h('button', { type: 'button', class: 'btn btn--sm btn--quiet' }, ico('copy', 'ico--sm'), 'Copy');
  btn.onclick = () => { copy(a.command); btn.replaceChildren(ico('check', 'ico--sm'), 'Copied'); later(() => btn.replaceChildren(ico('copy', 'ico--sm'), 'Copy'), 1800); announce('Command copied'); };
  return h('div', { class: 'cmd' }, h('div', { class: 'cmd__h' }, ico('term', 'ico--sm'), 'Run this in your terminal', h('span', { class: 'grow' }), btn), h('pre', { tabindex: '0', 'aria-label': 'Command' }, a.command), a.expect ? h('div', { class: 'cmd__expect' }, 'Expect: ' + a.expect) : null);
}
function ctxTabs(box, open) { $$('a.inline-ref, button.inline-file', box).forEach((el) => { el.tabIndex = open ? 0 : -1; }); }
function toggleCtx(box, btn) {
  const open = btn.getAttribute('aria-expanded') === 'true';
  const h0 = box.offsetHeight;
  box.classList.toggle('ctx--full', !open);
  btn.setAttribute('aria-expanded', String(!open));
  btn.textContent = open ? 'Read the rest' : 'Show less';
  ctxTabs(box, !open);
  if (reduced()) { box.classList.toggle('ctx--clamped', open); return; }
  if (!open) {
    box.classList.remove('ctx--clamped');
    const h1 = box.offsetHeight;
    box.animate([{ height: h0 + 'px', overflow: 'hidden' }, { height: h1 + 'px', overflow: 'hidden' }], { duration: 220, easing: EASE });
  } else {
    box.classList.add('ctx--clamped'); const h1 = box.offsetHeight; box.classList.remove('ctx--clamped');
    box.style.overflow = 'hidden';
    box.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 180, easing: EASE }).finished.then(() => { box.style.overflow = ''; box.classList.add('ctx--clamped'); }).catch(() => {});
    const top = box.getBoundingClientRect().top; if (top < HEAD + 20) scrollTo({ top: scrollY + top - HEAD - 30, behavior: 'smooth' });
  }
}
function optEl(a, o, i, d) {
  const w = whoOf(o);
  const checked = a.multi ? (d.choices || []).includes(o.label) : d.choice === o.label;
  const lid = `ol-${a.id}-${i}`, did = `od-${a.id}-${i}`;
  const b = h('button', { type: 'button', class: 'opt' + (o._new ? ' opt--new' : ''), role: a.multi ? 'checkbox' : 'radio', 'aria-checked': String(checked), 'aria-labelledby': lid, 'aria-describedby': w.text ? did : null, 'data-label': o.label, tabindex: (a.multi || checked || (!d.choice && i === 0)) ? '0' : '-1' },
    h('span', { class: 'opt__key', 'aria-hidden': 'true' }, String(i + 1)),
    h('span', { class: 'opt__label', id: lid }, o.label, o.recommended ? h('em', { class: 'rec' }, 'Recommended') : null, o._new ? h('em', { class: 'rec rec--new' }, 'New') : null),
    w.text ? h('span', { class: 'opt__who', id: did }, w.who ? [actor(w.who), ' '] : null, w.text) : null);
  b.onclick = () => pick(a.id, o.label);
  b.onkeydown = a.multi ? null : radioKeys;
  return b;
}
function answerEl(a, d) {
  const sec = h('section', { class: 'answer' + (a.multi ? ' answer--multi' : ''), id: 'ans-' + a.id, 'aria-label': 'Your answer to ' + a.id });
  const hasOpts = a.options.length > 0;
  sec.append(h('div', { class: 'answer__legend' }, h('b', { id: 'lg-' + a.id }, hasOpts ? 'Your answer' : 'Your reply'), h('span', null, hasOpts ? (a.multi ? 'Pick one or more, add a note, or both' : 'Pick one, add a note, or both') : 'Write a note')));
  if (hasOpts) sec.append(h('div', { class: 'opts', role: a.multi ? 'group' : 'radiogroup', 'aria-labelledby': 'lg-' + a.id }, a.options.map((o, i) => optEl(a, o, i, d))));
  const ta = h('textarea', { rows: '1', name: 'note-' + a.id, placeholder: a.kind === 'command' || a.kind === 'action' ? 'Anything Firstmate should know? (optional)' : hasOpts ? 'Add a note for Firstmate (optional)' : 'Write your reply', 'aria-label': 'Note for Firstmate' });
  ta.value = d.note || '';
  ta.oninput = () => { d.note = ta.value; syncSend(a.id); };
  sec.append(h('div', { class: 'note' }, ta));
  if ((d.note || '').trim()) sec.classList.add('note-open');
  const addNote = h('button', { type: 'button', class: 'btn btn--quiet note__add', 'aria-label': 'Add a note for Firstmate' }, '+ note');
  addNote.onclick = () => { sec.classList.add('note-open'); ta.focus(); };
  const send = h('button', { type: 'button', class: 'btn btn--primary send' }, ico('send', 'ico--sm'), h('span', { class: 'send__lbl' }), h('kbd', null, '⌘↵'));
  send.onclick = () => submit(a.id, 'answer');
  const snz = h('button', { type: 'button', class: 'btn btn--quiet snzbtn', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, ico('snooze', 'ico--sm'), 'Snooze', ico('down', 'ico--sm'));
  snz.onclick = () => openSnooze(a.id, snz);
  const drop = h('button', { type: 'button', class: 'btn btn--quiet actions__drop' }, 'Not doing this');
  drop.onclick = () => submit(a.id, 'drop');
  sec.append(h('div', { class: 'actions' }, send, addNote, snz, h('span', { class: 'grow' }), drop));
  later(() => syncSend(a.id), 0);
  return sec;
}
function cardFor(id) { return $(`#stage .q[data-id="${CSS.escape(id)}"]`); }
function syncSend(id) {
  const el = cardFor(id); if (!el) return;
  const d = S.drafts[id];
  const lbl = $('.send__lbl', el), btn = $('.send', el);
  const note = (d.note || '').trim();
  if (d.choice) lbl.replaceChildren('Send', h('span', { class: 'send__what' }, ' · ' + d.choice + (note ? ' + note' : '')));
  else if (note) lbl.replaceChildren('Send note');
  else lbl.replaceChildren('Send');
  btn.setAttribute('aria-disabled', String(!d.choice && !note));
  btn.classList.toggle('is-empty', !d.choice && !note);
  el.classList.toggle('has-pick', !!(d.choice || note));
}
function pick(id, label, { fromKey = false } = {}) {
  const d = S.drafts[id];
  const multi = S.asks.find((x) => x.id === id)?.multi;
  if (multi) {
    const set = new Set(d.choices || []);
    if (set.has(label)) set.delete(label); else set.add(label);
    d.choices = [...set];
    d.choice = d.choices.join('; ') || null;
  } else d.choice = fromKey && d.choice === label ? null : label;
  const el = cardFor(id); if (!el) return;
  $$('.opt', el).forEach((b, i) => {
    const on = multi ? d.choices.includes(b.dataset.label) : b.dataset.label === d.choice;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = multi || on || (!d.choice && i === 0) ? 0 : -1;
    if (on && !reduced()) $('.opt__key', b).animate([{ transform: 'scale(.7)' }, { transform: 'scale(1.12)' }, { transform: 'none' }], { duration: 260, easing: EASE_OUT });
  });
  $('.strip--bad', el)?.remove();
  syncSend(id);
}
function radioKeys(e) {
  const group = e.currentTarget.closest('.opts');
  const opts = $$('.opt', group);
  const i = opts.indexOf(e.currentTarget);
  let j = null;
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') j = (i + 1) % opts.length;
  if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') j = (i - 1 + opts.length) % opts.length;
  if (e.key === ' ') { e.preventDefault(); pick(group.closest('.q').dataset.id, e.currentTarget.dataset.label); return; }
  if (j == null) return;
  e.preventDefault();
  pick(group.closest('.q').dataset.id, opts[j].dataset.label);
  opts[j].focus();
}

function renderQueue() {
  const q = $('#queue');
  if (S.mode === 'all') { q.hidden = true; return; }
  const hard = hardAsks().filter((a) => a.id !== S.curId), soft = softAsks().filter((a) => a.id !== S.curId);
  if (!hard.length && !soft.length) { q.hidden = true; q.replaceChildren(); return; }
  q.hidden = false;
  const before = new Map($$('.qrow', q).map((r) => [r.dataset.id, r.getBoundingClientRect()]));
  const max = S.queueOpen ? hard.length : 3;
  const parts = [];
  if (bridgeOn()) {
    const chip = (a) => h('button', { type: 'button', class: 'qchip' + (a.soft ? ' qchip--soft' : ''), 'data-id': a.id, 'data-key': a.id, title: a.title, onclick: () => goTo(a.id) }, a.id);
    if (hard.length) parts.push(h('div', { class: 'qchips' }, h('span', null, `then ${hard.length} more:`), hard.map(chip)));
    if (soft.length) parts.push(h('div', { class: 'qchips' }, h('span', null, 'for later:'), soft.map(chip)));
    keepFocus(q, () => q.replaceChildren(...parts), () => $('.q__title', $('#stage')));
    updateSoJump();
    return;
  }
  if (hard.length) {
    parts.push(h('div', { class: 'queue__h' }, h('b', null, 'Up next'), h('span', { class: 'queue__n' }, hard.length), h('span', { class: 'grow' }), h('span', { class: 'queue__k' }, h('kbd', null, ']'), ' next')));
    parts.push(h('ul', { class: 'queue__list' }, hard.slice(0, max).map(qrow)));
    if (hard.length > 3) parts.push(h('button', { type: 'button', class: 'panel__more', 'data-key': 'qmore', onclick: () => { S.queueOpen = !S.queueOpen; renderQueue(); } }, S.queueOpen ? 'Show fewer' : `Show ${hard.length - 3} more`));
  }
  if (soft.length) {
    parts.push(h('div', { class: 'queue__h queue__h--soft' }, h('b', null, 'When you have time'), h('span', { class: 'queue__n' }, soft.length), h('span', { class: 'grow' }), h('span', null, 'from the backlog')));
    parts.push(h('ul', { class: 'queue__list' }, soft.slice(0, 3).map(qrow)));
  }
  keepFocus(q, () => q.replaceChildren(...parts), () => $('.q__title', $('#stage')));
  flip($$('.qrow', q), before);
  updateSoJump();
}
function qrow(a) {
  const d = S.drafts[a.id];
  const draft = d && (d.choice || (d.note || '').trim());
  return h('li', null, h('button', { type: 'button', class: 'qrow', 'data-id': a.id, 'data-key': a.id, onclick: () => goTo(a.id) },
    h('span', { class: 'qrow__dot' + (a.kind === 'command' || a.kind === 'action' ? ' qrow__dot--cmd' : a.soft ? ' qrow__dot--soft' : '') }),
    h('span', { class: 'qrow__t' }, a.title),
    S.newIds.has(a.id) ? h('span', { class: 'tag tag--new' }, 'New') : null,
    draft ? h('span', { class: 'tag tag--draft', title: 'Your draft is kept' }, 'Draft', d.choice ? ': ' + d.choice : '') : null,
    a.soft ? null : h('span', { class: 'qrow__age', 'data-dur': a.created }, dur(NOW() - a.created))));
}
function flip(els, before, { duration = 320 } = {}) {
  if (reduced()) return;
  for (const el of els) {
    const r0 = before.get(el.dataset.id);
    const r1 = el.getBoundingClientRect();
    if (!r0) { el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: EASE }); continue; }
    const dx = r0.left - r1.left, dy = r0.top - r1.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration, easing: EASE });
  }
}


/* ================= motion: the hand-off ================= */
// One swap at a time. Presses during a swap retarget it instead of chaining exits (no strobe),
// and #stage/#queue are inert until the new card has settled, so a second click or key can't land on it.
const swapState = { busy: false, pending: false, out: null, outId: null, reversed: false, dir: 1, fresh: false, focus: true };
function setInert(on) { S.settling = on; for (const s of ['#stage', '#queue']) { const el = $(s); if (el) el.inert = on; } }
function swapStage(dir = 1, { fresh = false, focus = true } = {}) {
  swapState.dir = dir; swapState.fresh = swapState.fresh || fresh; swapState.focus = focus;
  if (swapState.busy) {
    swapState.pending = true;
    const o = swapState.out;
    if (o && o.playState === 'running' && swapState.outId === (S.curId || '__clear') && !swapState.reversed) { o.reverse(); swapState.reversed = true; }
    return;
  }
  runSwap();
}
async function runSwap() {
  swapState.busy = true; swapState.pending = false;
  setInert(true);
  const stage = $('#stage');
  const r = reduced();
  for (let guard = 0; guard < 8; guard++) {
    const old = stage.firstElementChild;
    const shown = old ? (old.dataset.id || (old.matches('.receipt') ? '__receipt' : '__clear')) : null;
    if (shown === (S.curId || '__clear') && !swapState.fresh) break;
    const h0 = stage.offsetHeight;
    if (old) {
      swapState.outId = shown; swapState.reversed = false;
      const out = swapState.out = r
        ? old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, fill: 'forwards' })
        : old.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateY(${-8 * swapState.dir}px) scale(0.99)` }], { duration: 170, easing: EASE_IN, fill: 'forwards' });
      await out.finished.catch(() => {});
      swapState.out = null;
      if (swapState.reversed) {
        out.cancel(); swapState.reversed = false;
        if ((S.curId || '__clear') === shown) { swapState.pending = false; break; }
      }
    }
    const fresh = swapState.fresh; swapState.fresh = false;
    const next = cur() ? card(cur()) : clearEl(fresh);
    stage.replaceChildren(next);
    // The old card is invisible now, so jump the scroll instead of animating it against the entry.
    const top = $('#nowMain').getBoundingClientRect().top;
    if (top < HEAD + 8) scrollTo({ top: Math.max(0, scrollY + top - HEAD - 12), behavior: 'instant' });
    const h1 = stage.offsetHeight;
    renderNowHead(); renderQueue(); keepBox();
    if (r) await next.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 }).finished.catch(() => {});
    else {
      stage.style.overflow = 'clip'; stage.style.overflowClipMargin = '28px';
      stage.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 280, easing: EASE }).finished.catch(() => {}).then(() => { stage.style.overflow = ''; stage.style.overflowClipMargin = ''; });
      await next.animate([{ opacity: 0, transform: `translateY(${12 * swapState.dir}px)` }, { opacity: 1, transform: 'none' }], { duration: 280, easing: EASE, fill: 'backwards' }).finished.catch(() => {});
    }
    if (!swapState.pending) break;
    swapState.pending = false;
  }
  await sleep(r ? 0 : 120);
  if (swapState.pending) { swapState.busy = false; runSwap(); return; }
  setInert(false);
  swapState.busy = false;
  if (swapState.focus && S.view === 'now') $('.q__title, .clear__t', stage)?.focus({ preventScroll: true });
  swapState.focus = true;
  renderNowHead(); renderQueue();
}

function inView(el, pad = 10) { if (!el || !el.offsetParent) return null; const r = el.getBoundingClientRect(); return r.top >= HEAD - 2 && r.top <= innerHeight - pad ? r : null; }
function fly(text, fromRect, target) {
  if (reduced() || !fromRect || !target) return false;
  const tr = target.getBoundingClientRect();
  if (tr.top > innerHeight - 10 || tr.bottom < HEAD) return false;
  const f = h('div', { class: 'flyer', 'aria-hidden': 'true' }, ico('check', 'ico--sm'), text);
  document.body.append(f);
  const fr = f.getBoundingClientRect();
  const x0 = fromRect.left + fromRect.width / 2 - fr.width / 2, y0 = fromRect.top + fromRect.height / 2 - fr.height / 2;
  const x1 = tr.left + Math.min(24, tr.width / 4), y1 = tr.top + (tr.height - fr.height) / 2;
  const mx = (x0 + x1) / 2, my = Math.min(y0, y1) - 60;
  f.style.left = '0px'; f.style.top = '0px';
  f.animate([
    { transform: `translate(${x0}px, ${y0 + 6}px) scale(0.9)`, opacity: 0 },
    { transform: `translate(${x0}px, ${y0 - 4}px) scale(1)`, opacity: 1, offset: 0.12 },
    { transform: `translate(${mx}px, ${my}px) scale(0.96)`, opacity: 1, offset: 0.5 },
    { transform: `translate(${x1 + (x0 - x1) * 0.06}px, ${y1 + (y0 - y1) * 0.06}px) scale(0.9)`, opacity: 1, offset: 0.85 },
    { transform: `translate(${x1}px, ${y1}px) scale(0.85)`, opacity: 0 },
  ], { duration: 560, easing: 'cubic-bezier(0.45, 0, 0.2, 1)' }).finished.then(() => f.remove());
  return true;
}

/* ================= the dock: the hand-off at any width ================= */
// When "With Firstmate" is off-screen (half width, other tabs, or its drawer is closed), one line at the bottom
// carries the countdown and Undo. It lives exactly as long as the undo window, then says "Firstmate has it".
let dockSig = '';
function trayVisible() { return S.view === 'now' && !!inView($('#trayH'), 80); }
function renderDock() {
  const d = $('#dock');
  const pending = S.tray.filter((t) => t.stage === 'grace' || t.stage === 'held');
  const recent = S.tray.find((t) => t.sentAt && NOW() - t.sentAt < 1600 && t.stage !== 'undone' && t.stage !== 'failed');
  const top = pending[0] || recent;
  if (!top || trayVisible()) { hideDock(); return; }
  const sig = `${top.key}:${top.stage === 'grace' || top.stage === 'held' ? top.stage : 'sent'}:${pending.length}`;
  if (sig !== dockSig) { dockSig = sig; buildDock(d, top, pending); }
  const w = $('[data-dock-wait]', d);
  if (w && top.stage === 'grace') w.textContent = `sending in ${Math.max(1, Math.ceil((top.graceEnd - NOW()) / 1000))}s`;
  if (d.hidden || d.dataset.leaving) showDock();
}
function buildDock(d, top, pending) {
  const label = top.action === 'drop' ? 'Not doing this' : top.choice || 'your note';
  let kids;
  if (top.stage === 'grace') kids = [ring(NOW() - (top.graceEnd - GRACE)), h('span', { class: 'dock__t' }, h('span', { class: 'qid' }, top.id), ' ', h('q', null, label)),
    h('span', { class: 'dock__wait', 'data-dock-wait': '' }, `sending in ${Math.ceil((top.graceEnd - NOW()) / 1000)}s`),
    pending.length > 1 ? h('span', { class: 'dock__more' }, `+${pending.length - 1} more`) : null, h('span', { class: 'grow' }),
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'dock-act', onclick: () => undo(top.key) }, ico('undo', 'ico--sm'), pending.length > 1 ? 'Undo last' : 'Undo', h('kbd', null, 'u'))];
  else if (top.stage === 'held') kids = [ico('off', 'dock__warn'), h('span', { class: 'dock__t' }, 'Kept here: ', h('q', null, label), '. It goes out when the server is back.'), h('span', { class: 'grow' }),
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'dock-act', onclick: () => undo(top.key) }, 'Undo')];
  else kids = [ico('check-c', 'dock__ok'), h('span', { class: 'dock__t' }, 'Firstmate has ', h('q', null, label), '.'), h('span', { class: 'grow' }),
    h('button', { type: 'button', class: 'linkbtn', 'data-f': 'dock-act', onclick: showTray }, 'See progress')];
  const inner = h('div', { class: 'dock__in' }, kids);
  const hadFocus = d.contains(document.activeElement);
  d.replaceChildren(inner);
  if (!reduced() && !d.hidden) inner.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150 });
  if (hadFocus) $('[data-f="dock-act"]', inner)?.focus({ preventScroll: true });
}
function showDock() {
  const d = $('#dock');
  const wasHidden = d.hidden;
  delete d.dataset.leaving; d.getAnimations().forEach((x) => x.cancel());
  d.hidden = false;
  document.documentElement.style.setProperty('--dock-space', (d.offsetHeight + 20) + 'px');
  if (wasHidden && !reduced()) d.animate([{ transform: 'translate(-50%, 130%)', opacity: 0 }, { transform: 'translate(-50%, 0)', opacity: 1 }], { duration: 240, easing: EASE });
}
function hideDock(now) {
  const d = $('#dock');
  if (d.hidden || (d.dataset.leaving && !now)) return;
  dockSig = '';
  document.documentElement.style.setProperty('--dock-space', '0px');
  const hadFocus = d.contains(document.activeElement);
  const fin = () => { d.hidden = true; d.replaceChildren(); delete d.dataset.leaving; if (hadFocus) ($('#stage .q__title, #clearTitle') || $('#tab-' + S.view))?.focus({ preventScroll: true }); };
  if (now || reduced()) { d.getAnimations().forEach((x) => x.cancel()); fin(); return; }
  d.dataset.leaving = '1';
  d.animate([{ transform: 'translate(-50%, 0)', opacity: 1 }, { transform: 'translate(-50%, 130%)', opacity: 0 }], { duration: 200, easing: EASE_IN, fill: 'forwards' }).finished.then(() => { if (d.dataset.leaving) fin(); d.getAnimations().forEach((x) => x.cancel()); }).catch(() => {});
}
function showTray() {
  if (S.view !== 'now') setView('now');
  const p = $('#trayH').closest('.panel');
  p.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
  $('#trayH').tabIndex = -1; $('#trayH').focus({ preventScroll: true });
}
let dockRaf = 0;
addEventListener('scroll', () => { if (!dockRaf) dockRaf = requestAnimationFrame(() => { dockRaf = 0; renderDock(); }); }, { passive: true });

/* ================= answering ================= */
function submit(id, action = 'answer', extra = {}) {
  const a = S.asks.find((x) => x.id === id);
  if (!a || a._sending) return;
  if (action !== 'snooze') a.failed = null;
  const d = S.drafts[id] || (S.drafts[id] = { choice: null, choices: [], note: '' });
  const note = (d.note || '').trim();
  const el = cardFor(id);
  if (action === 'answer' && !d.choice && !note) {
    const strip = el && $('.q__strip', el);
    if (strip && !$('.strip--bad', strip)) { const s = h('div', { class: 'strip strip--bad', role: 'alert' }, ico('info'), h('div', { class: 'strip__body' }, 'Pick an option or write a note first. Or use Snooze if it can wait.')); strip.append(s); expand(s); }
    ($('.opt[tabindex="0"]', el) || $('textarea', el))?.focus();
    return;
  }
  a._sending = true;
  const sendR = el && inView($('.send', el), 40);
  const fromRect = sendR || (el ? $('.q__title', el).getBoundingClientRect() : null);
  const index = S.asks.indexOf(a);
  const lane = a.soft ? softAsks() : hardAsks();
  const li = lane.indexOf(a);
  let next = S.mode === 'all' ? lane[li + 1] || null : lane[li + 1] || lane[li - 1] || null;
  if (!next && a.soft && S.mode === 'focus') next = hardAsks()[0] || null;
  S.asks.splice(index, 1);
  S.newIds.delete(id);
  if (S.halfway === id) S.halfway = null;
  let it = null;
  // A new answer replaces the earlier one that didn't go through.
  S.tray = S.tray.filter((t) => !(t.id === id && t.stage === 'failed'));
  dropToast('fail-' + id);
  if (action === 'snooze') { const sn = { ask: a, until: extra.until, index, pending: true }; S.snoozed.unshift(sn); snooze(sn); }
  else {
    const opt = a.options.find((o) => o.label === d.choice);
    const picks = a.multi && action === 'answer' && d.choices && d.choices.length ? d.choices.map((c) => (a.options.find((o) => o.label === c) || { raw: c }).raw) : null;
    it = { key: ++S.seq, id, ask: a, index, title: a.title, action, choice: action === 'drop' ? null : d.choice, choices: picks || undefined, raw: action === 'drop' || picks ? null : opt ? opt.raw : null,
      note: action === 'drop' ? '' : note, revision: a.revision, at: NOW(), stage: S.offline ? 'held' : 'grace', graceEnd: NOW() + GRACE, fresh: true };
    S.tray.unshift(it);
    if (S.offline) keepHeld();
  }
  if (S.mode === 'focus' && S.curId === id) setInert(true);
  renderHeader();
  renderRail();
  renderDock();
  const pill = action === 'snooze' ? `Snoozed until ${extra.label}` : action === 'drop' ? 'Not doing this' : (d.choice || 'Note sent');
  const target = action === 'snooze' ? inView($('#snzH'), 40) && $('#snzH') : trayVisible() ? $('#trayH') : !$('#dock').hidden ? $('#dock') : null;
  fly(pill, fromRect, target);
  if (S.mode === 'all') leaveAll(a, it, action, extra, next);
  else if (S.curId === id) { S.curId = next?.id || null; if (moveHold.on() && action !== 'snooze') holdAnswered(a, it, next); else swapStage(1, { fresh: !next }); }
  else { renderNowHead(); renderQueue(); }
  const verb = action === 'snooze' ? `Snoozed until ${extra.label}.` : action === 'drop' ? 'Marked as not doing. Undo within 4 seconds with U.' : S.offline ? 'Kept on this page. It goes to Firstmate when the server is back.' : 'Handed to Firstmate. Sending in 4 seconds; press U to undo.';
  announce(`${verb} ${next && S.mode === 'focus' ? 'Next: ' + next.title.replace(/[^.?!]$/, '$&.') : !hardAsks().length ? 'That was the last question.' : ''}`);
  if (action === 'snooze' && !target) toast(`Snoozed until ${extra.label}.`, { label: 'Undo', fn: () => unsnooze(a.id) });
  if (S.offline) renderBanner();
}

function leaveAll(a, it, action, extra, next) {
  const el = cardFor(a.id);
  if (!el) return;
  const de = document.documentElement;
  de.style.overflowAnchor = 'none'; document.body.style.overflowAnchor = 'none';
  const r0 = el.getBoundingClientRect();
  const actTop = ($('.actions', el) || el).getBoundingClientRect().top;
  const receipt = answerReceipt(a, it, action, extra);
  // A question settled in the terminal never takes focus from wherever the captain is typing.
  const takesFocus = action !== 'elsewhere' || el.contains(document.activeElement);
  const held = moveHold.on();
  if (held) { receipt.classList.add('receipt--held'); receipt.style.height = r0.height + 'px'; Box.on = true; Box.at = NOW(); }
  el.replaceWith(receipt);
  const h1 = receipt.offsetHeight;
  if (r0.top < HEAD) {
    // The card's top was above the header: put the receipt where its buttons were, so the send is seen.
    const want = Math.max(HEAD + 16, Math.min(actTop - h1 - 8, innerHeight * 0.35));
    scrollTo({ top: scrollY + receipt.getBoundingClientRect().top - want, behavior: 'instant' });
    if (!reduced()) {
      receipt.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: EASE });
      receipt.nextElementSibling?.animate([{ opacity: 0.4, transform: 'translateY(28px)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: EASE });
    }
  } else if (!reduced() && !held) receipt.animate([{ height: r0.height + 'px', opacity: 0.5 }, { height: h1 + 'px', opacity: 1 }], { duration: 320, easing: EASE });
  later(() => { de.style.overflowAnchor = ''; document.body.style.overflowAnchor = ''; }, 380);
  const nextCard = next ? cardFor(next.id) : null;
  if (!hardAsks().length && !$('#clearCard')) {
    later(() => { const c = clearEl(true); const sd = $('#softdiv'); sd ? sd.before(c) : $('#stage').append(c); if (!inView(c, 120)) c.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' }); if (takesFocus) $('#clearTitle')?.focus({ preventScroll: true }); }, 340);
  } else if (nextCard) later(() => { const t = $('.q__title', nextCard); if (!inView(t, 60)) nextCard.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' }); if (takesFocus) t.focus({ preventScroll: true }); }, 340);
  else if (takesFocus) receipt.focus({ preventScroll: true });
  later(() => removeReceipt(receipt), it && it.stage === 'grace' ? GRACE + 200 : 1400);
  renderNowHead();
}
function answerReceipt(a, it, action, extra) {
  const label = action === 'snooze' ? `Snoozed until ${extra.label}` : action === 'drop' ? 'Not doing this' : action === 'elsewhere'
    ? (extra.how === 'snoozed' ? 'Snoozed in the terminal' : extra.how === 'answered' ? 'Answered in the terminal' : 'No longer needs you')
    : ['Sent to Firstmate: ', h('q', null, it.choice || 'your note')];
  const grace = it && it.stage === 'grace';
  return h('div', { class: 'receipt', 'data-k': it ? it.key : '', 'data-id': a.id, tabindex: '-1' }, ico('check-c'), h('span', { class: 'receipt__t' }, h('span', { class: 'qid' }, a.id), ' ', label),
    h('span', { class: 'grow' }), it ? h('span', { class: 'receipt__wait', 'data-grace': grace ? it.key : null }, grace ? 'Sending in 4s' : receiptStage(it)) : null,
    grace ? h('button', { type: 'button', class: 'btn btn--sm', onclick: () => undo(it.key) }, 'Undo') : null);
}
// The receipt says where the answer really is: counting down, sent, then picked up.
function receiptStage(it) { return it.stage === 'failed' ? 'Didn’t go through' : it.stage === 'held' ? 'Kept on this page' : it.stage === 'sending' ? 'Sending' : RANK[it.stage] >= RANK.seen ? 'Firstmate has it' : 'Sent'; }
function removeReceipt(receipt) {
  if (!receipt.isConnected) return;
  if (Box.on && receipt.classList.contains('receipt--held')) { Box.after.push(() => removeReceipt(receipt)); return; }
  // Scrolled past it: drop it without moving what you're reading.
  if (receipt.getBoundingClientRect().bottom < HEAD + 4) { keepAnchor($('#stage'), () => receipt.remove()); return; }
  const lost = receipt.offsetHeight + 14;
  if (!reduced() && scrollY + innerHeight > document.documentElement.scrollHeight - lost - 4) scrollBy({ top: -lost, behavior: 'smooth' });
  const hadFocus = receipt === document.activeElement;
  collapse(receipt).then(() => { if (hadFocus) $('#stage .q__title, #clearTitle')?.focus({ preventScroll: true }); });
}

function collapse(el, { duration = 240 } = {}) {
  if (!el || !el.isConnected) return Promise.resolve();
  if (reduced()) { el.remove(); return Promise.resolve(); }
  const cs = getComputedStyle(el);
  el.style.overflow = 'hidden';
  return el.animate([
    { height: el.offsetHeight + 'px', opacity: 1, marginTop: cs.marginTop, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom },
    { height: '0px', opacity: 0, marginTop: '0px', paddingTop: '0px', paddingBottom: '0px' },
  ], { duration, easing: EASE, fill: 'forwards' }).finished.then(() => el.remove()).catch(() => el.remove());
}
function expand(el, { duration = 220, delay = 0 } = {}) {
  if (reduced() || !el.isConnected) return;
  el.style.overflow = 'hidden';
  const h1 = el.scrollHeight;
  el.animate([{ height: '0px', opacity: 0 }, { height: h1 + 'px', opacity: 1 }], { duration, delay, easing: EASE, fill: 'backwards' }).finished.then(() => { el.style.overflow = ''; }).catch(() => {});
}
// Close a disclosure with the same tween it opened with.
function fold(el, open, { duration = 180 } = {}) {
  if (open) { el.hidden = false; expand(el); return; }
  if (reduced()) { el.hidden = true; return; }
  el.style.overflow = 'hidden';
  el.animate([{ height: el.offsetHeight + 'px', opacity: 1 }, { height: '0px', opacity: 0 }], { duration, easing: EASE }).finished.then(() => { el.hidden = true; el.style.overflow = ''; }).catch(() => {});
}

function undo(key) {
  const it = key ? S.tray.find((t) => t.key === key) : S.tray.find((t) => t.stage === 'grace' || t.stage === 'held');
  if (!it || (it.stage !== 'grace' && it.stage !== 'held')) {
    const last = it || S.tray.find((t) => t.stage !== 'undone' && t.stage !== 'failed');
    if (last) toast(`Too late: ${last.id} already went to Firstmate.`, { label: 'See it', fn: showTray, tone: 'warn' });
    else announce('Nothing to undo.');
    return;
  }
  S.tray = S.tray.filter((t) => t !== it);
  if (it.stage === 'held') keepHeld();
  const a = it.ask; a._sending = false;
  addAsk(a, it.index);
  Box.at = NOW();
  const rc = $(`.receipt[data-k="${it.key}"]`);
  if (S.mode === 'focus') { S.curId = a.id; swapStage(-1); }
  else {
    const c = card(a);
    if (rc) rc.replaceWith(c);
    else {
      const prev = S.asks[S.asks.indexOf(a) - 1];
      const pc = prev && cardFor(prev.id);
      keepAnchor($('#stage'), () => { pc ? pc.after(c) : $('#stage').prepend(c); });
    }
    if (!a.soft) $('#clearCard')?.remove();
    if (!inView($('.q__title', c), 80)) c.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
    $('.q__title', c).focus({ preventScroll: true });
  }
  renderRail(); renderHeader(); renderBanner(); renderDock();
  toast('Brought back. Nothing was sent.');
}
// Snoozing is sent at once (no grace); Undo or Bring back wakes it again.
async function snooze(sn) {
  const a = sn.ask;
  let res = null;
  try { res = await post('/api/answer', { id: a.id, revision: a.revision, action: 'later', until: new Date(sn.until).toISOString() }); } catch { res = null; }
  if (res && res.ok) { a.revision = res.body.ask.revision; sn.pending = false; return; }
  S.snoozed = S.snoozed.filter((x) => x !== sn);
  a._sending = false;
  if (S.recs.get(a.id) && isOpen(S.recs.get(a.id))) {
    addAsk(a, sn.index);
    if (S.mode === 'focus' && !S.curId) { S.curId = a.id; swapStage(1, { focus: false }); } else if (S.mode === 'all') renderNow(); else { renderNowHead(); renderQueue(); }
  }
  renderRail(); renderHeader();
  toast(`Couldn’t snooze ${a.id}: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}. It’s back in your list.`, { tone: 'warn' });
}
async function unsnooze(id) {
  const s = S.snoozed.find((x) => x.ask.id === id); if (!s) return;
  S.snoozed = S.snoozed.filter((x) => x !== s);
  s.ask._sending = false;
  const rec = S.recs.get(id);
  const revision = s.pending ? null : (s.ask.revision ?? rec?.revision);
  addAsk(s.ask, s.index);
  if (!S.session.includes(id) && !s.ask.soft) S.session.push(id);
  if (S.mode === 'focus') { S.curId = id; swapStage(-1); } else renderNow();
  renderRail(); renderHeader();
  announce(`Brought back: ${s.ask.title}`);
  let res = null;
  try { res = await post('/api/answer', { id, revision: revision ?? s.ask.revision, action: 'wake' }); } catch { res = null; }
  if (res && res.ok) { s.ask.revision = res.body.ask.revision; return; }
  toast(`${id} is back on this page, but the server didn’t record it: ${res ? friendly(String(res.body.error || res.status), res.status) : 'it isn’t answering'}. It wakes by itself at its time.`, { tone: 'warn' });
}

// After its 4 seconds the server refused an answer. If the question is still open, the card comes back
// with the draft and the reason; if it was settled elsewhere, the tray says so and nothing comes back.
function failAnswer(it, reason) {
  const a = it.ask;
  const rec = S.recs.get(a.id);
  if (rec && rec.answer && !isOpen(rec)) reason = friendly('already answered', 409);
  it.stage = 'failed';
  it.reason = reason;
  a._sending = false;
  S.tray = S.tray.filter((t) => t !== it);
  S.tray.unshift(it);
  const back = rec && isOpen(rec) && !S.asks.some((x) => x.id === a.id);
  if (back) {
    a.failed = reason;
    if (it.action === 'answer') S.drafts[a.id] = { choice: it.choice, choices: it.choices ? it.choices.map((c) => (a.options.find((o) => o.raw === c) || { label: c }).label) : [], note: it.note };
    if (rec.revision !== a.revision) Object.assign(a, askFrom(rec), { failed: reason });
    addAsk(a, 0);
  }
  renderHeader(); renderRail(); renderDock();
  if (back) {
    if (S.mode === 'all') renderNow();
    else if (!S.curId) { S.curId = a.id; swapStage(1, { focus: false }); } else { renderNowHead(); renderQueue(); }
    toast(`${a.id} didn’t go through. Your pick and note are kept.`, { label: 'Open it', fn: () => { setView('now'); goTo(a.id); }, tone: 'warn', sticky: true, silent: true, key: 'fail-' + a.id });
    announce(`${a.id} didn’t go through: ${reason} Your pick and note are kept.`);
  } else {
    const rc = $(`#stage .receipt[data-k="${it.key}"]`);
    if (rc) { rc.classList.add('receipt--fail'); $('.receipt__t', rc).replaceChildren(h('span', { class: 'qid' }, a.id), ' ', reason); $('.btn', rc)?.remove(); }
    toast(`${a.id} didn’t go through: ${reason}`, { tone: 'warn', sticky: true });
  }
}

function goTo(id, dir) {
  if (!S.asks.some((a) => a.id === id)) return;
  if (S.mode === 'all') { const c = cardFor(id); c?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); $('.q__title', c)?.focus({ preventScroll: true }); return; }
  const i0 = S.asks.findIndex((a) => a.id === S.curId), i1 = S.asks.findIndex((a) => a.id === id);
  S.curId = id;
  swapStage(dir || (i1 >= i0 ? 1 : -1));
}
function step(n) {
  if (!S.asks.length) return;
  if (S.mode === 'all') {
    const cards = $$('#stage .q[data-id]');
    if (!cards.length) return;
    const at = cards.findIndex((c) => c.contains(document.activeElement));
    const j = Math.max(0, Math.min(cards.length - 1, (at < 0 ? 0 : at + n)));
    goTo(cards[j].dataset.id); return;
  }
  const c = cur();
  const lane = c?.soft ? softAsks() : hardAsks().length ? hardAsks() : softAsks();
  if (!lane.length) return;
  const i = lane.findIndex((a) => a.id === S.curId);
  const j = (i + n + lane.length) % lane.length;
  goTo(lane[j].id, n);
}

/* snooze picker: a small dialog, not a menu (it holds a select and a time field) */
let popState = null;
function openSnooze(id, btn, { fromKey = false } = {}) {
  closePop();
  if (fromKey && !inView(btn, 120)) { btn.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' }); later(() => openSnooze(id, btn), reduced() ? 0 : 320); return; }
  const wrap = btn.parentElement; wrap.style.position = 'relative';
  const evening = atLocal(0, 19, 30) > NOW() + 30 * MIN ? atLocal(0, 19, 30) : atLocal(1, 19, 30);
  const opts = [['In 1 hour', NOW() + HOUR], [evening > atLocal(0, 23, 59) ? 'Tomorrow evening' : 'This evening', evening], ['Tomorrow morning', atLocal(1, 9, 0)]];
  const pop = h('div', { class: 'pop', role: 'dialog', 'aria-label': 'Snooze until' });
  opts.forEach(([l, at]) => pop.append(h('button', { type: 'button', class: 'pop__item', onclick: () => { closePop(); submit(id, 'snooze', { until: at, label: when(at) }); } }, ico('clock', 'ico--sm'), h('span', null, l), h('span', null, when(at)))));
  pop.append(h('div', { class: 'pop__sep' }));
  const day = h('select', { name: 'snooze-day', 'aria-label': 'Day' }, ['Today', 'Tomorrow', ...[2, 3, 4, 5].map((n) => dayLabel(atLocal(n, 12, 0)))].map((t, i) => h('option', { value: String(i) }, t)));
  day.value = '1';
  const tm = h('input', { type: 'time', name: 'snooze-time', value: '09:00', 'aria-label': 'Time' });
  const go = h('button', { type: 'button', class: 'btn btn--sm' }, 'Snooze');
  go.onclick = () => { const [hh, mm] = tm.value.split(':').map(Number); const at = atLocal(Number(day.value), hh || 9, mm || 0); if (at <= NOW()) { toast('Pick a time later than now.', { tone: 'warn' }); return; } closePop(); submit(id, 'snooze', { until: at, label: when(at) }); };
  pop.append(h('div', { class: 'pop__pick' }, h('span', null, 'Pick'), day, tm, go));
  pop.style.left = btn.offsetLeft + 'px';
  const below = btn.getBoundingClientRect().bottom + 240 < innerHeight;
  if (below) pop.style.top = (btn.offsetTop + btn.offsetHeight + 6) + 'px';
  else pop.style.bottom = (wrap.offsetHeight - btn.offsetTop + 6) + 'px';
  wrap.append(pop);
  btn.setAttribute('aria-expanded', 'true');
  if (!reduced()) pop.animate([{ opacity: 0, transform: `translateY(${below ? -4 : 4}px) scale(0.97)` }, { opacity: 1, transform: 'none' }], { duration: 160, easing: EASE });
  const items = $$('.pop__item', pop);
  items[0].focus({ preventScroll: true });
  pop.onkeydown = (e) => {
    const all = [...items, day, tm, go];
    const i = all.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(true); }
    else if (e.key === 'ArrowDown' && i < items.length) { e.preventDefault(); all[Math.min(i + 1, all.length - 1)].focus(); }
    else if (e.key === 'ArrowUp' && i <= items.length && i > 0) { e.preventDefault(); all[i - 1].focus(); }
    else if (e.key === 'Tab' && !e.shiftKey && i === all.length - 1) { e.preventDefault(); items[0].focus(); }
    else if (e.key === 'Tab' && e.shiftKey && i === 0) { e.preventDefault(); go.focus(); }
  };
  popState = { pop, btn };
}
function closePop(refocus) {
  if (!popState) return;
  const { pop, btn } = popState; popState = null;
  btn.setAttribute('aria-expanded', 'false');
  pop.remove();
  if (refocus) btn.focus();
}
document.addEventListener('pointerdown', (e) => { if (popState && !popState.pop.contains(e.target) && e.target !== popState.btn && !popState.btn.contains(e.target)) closePop(); });


/* ================= rail ================= */
function renderRail() { renderTray(); renderWaits(); renderSnoozed(); renderToday(); renderMini(); }
function renderMini() {
  const box = $('#ministrip');
  const busy = activeTray().filter((t) => t.stage !== 'done').length;
  const go = (sel) => () => { if (bridgeOn()) { setDrawer(sel === '#trayH' ? 'fm' : 'wait'); return; } const p = $(sel)?.closest('.panel'); p?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); $(sel).tabIndex = -1; $(sel).focus({ preventScroll: true }); };
  const chips = [];
  if (busy) chips.push(h('button', { type: 'button', id: 'ms-tray', class: 'is-busy', onclick: go('#trayH') }, ico('send', 'ico--sm'), h('b', null, busy), ' with Firstmate'));
  if (S.waits.length) chips.push(h('button', { type: 'button', id: 'ms-wait', onclick: go('#waitH') }, ico('hourglass', 'ico--sm'), h('b', null, S.waits.length), ' waiting on others'));
  if (S.snoozed.length) chips.push(h('button', { type: 'button', id: 'ms-snz', onclick: go('#snzH') }, ico('snooze', 'ico--sm'), h('b', null, S.snoozed.length), ' snoozed'));
  box.replaceChildren(...chips);
}

function trayPhase(t) { return t.stage === 'grace' || t.stage === 'held' || t.stage === 'failed' ? t.stage : t.stage === 'sending' ? 'grace' : 'track'; }
function renderTray() {
  const list = $('#tray');
  const all = activeTray();
  const live = all.filter((t) => t.stage !== 'done'), done = all.filter((t) => t.stage === 'done');
  const prs = prsWithFirstmate();
  const items = S.trayDoneOpen ? [...live, ...done] : live;
  $('#trayN').textContent = live.filter((t) => t.stage !== 'failed').length + prs.length || '';
  $('#trayEmpty').hidden = live.length + prs.length + done.length > 0;
  list.parentElement.hidden = live.length + prs.length + done.length === 0;
  const pl = $('#trayPrs');
  pl.hidden = !prs.length;
  pl.replaceChildren(...prs.map((p) => h('li', { class: 'tray__item', 'data-k': 'pr:' + p.url }, h('div', { class: 'tray__t' }, h('a', { class: 'qid', href: p.url, target: '_blank', rel: 'noopener' }, p.ref), h('span', null, p.title)),
    h('div', { class: 'tray__said' }, 'Your note: ', h('q', null, p.with_firstmate.note || ''), ' · ', prTag(p)))));
  const doneBtn = $('#trayDone');
  doneBtn.hidden = !done.length;
  doneBtn.textContent = S.trayDoneOpen ? 'Hide done today' : `Done today ${done.length}`;
  doneBtn.setAttribute('aria-expanded', String(!!S.trayDoneOpen));
  doneBtn.onclick = () => { S.trayDoneOpen = !S.trayDoneOpen; renderTray(); };
  const shown = items.slice(0, S.trayOpen ? items.length : 4);
  const newestGrace = items.find((t) => t.stage === 'grace');
  const panel = list.closest('.panel');
  const h0 = panel.offsetHeight;
  let grew = false;
  keepFocus(list, () => {
    const els = reconcile(list, shown, (t) => t.key, (t) => `${trayPhase(t)}|${t === newestGrace ? 'u' : ''}`, trayItem);
    els.forEach((el, i) => {
      const t = shown[i];
      if (trayPhase(t) === 'track') patchSteps(el, t);
      if (el._isNew && t.fresh && !reduced()) { grew = true; expand(el, { duration: 220, delay: 440 }); later(() => el.classList.add('is-flash'), 480); }
      t.fresh = false;
    });
  }, () => $('#trayH'));
  const more = $('#trayMore');
  more.hidden = items.length <= 4;
  more.textContent = S.trayOpen ? 'Show fewer' : `Show ${items.length - 4} more`;
  more.onclick = () => { S.trayOpen = !S.trayOpen; renderTray(); };
  const h1 = panel.offsetHeight;
  if (!grew && !reduced() && Math.abs(h1 - h0) > 2 && h0 > 0) { panel.style.overflow = 'clip'; panel.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 200, easing: EASE }).finished.catch(() => {}).then(() => { panel.style.overflow = ''; }); }
  renderMini();
  if (S.snap) renderMove();
  for (const rc of $$('#stage .receipt[data-k]')) { const t = S.tray.find((x) => String(x.key) === rc.dataset.k); const w = $('.receipt__wait', rc); if (t && w && t.stage !== 'grace') w.textContent = receiptStage(t); }
}
// PRs the captain handed to Firstmate from the PR pane that it has not picked up yet.
function prsWithFirstmate() {
  const p = S.snap && S.snap.prs;
  return p ? [...(p.mine || []), ...(p.asked || [])].filter((x) => x.with_firstmate && !x.with_firstmate.acknowledged && !x.dismissed) : [];
}
function trayItem(it) {
  const li = h('li', { class: 'tray__item' + (it.stage === 'failed' ? ' tray__item--fail' : ''), 'data-k': it.key });
  li.append(h('div', { class: 'tray__t' }, h('span', { class: 'qid' }, it.id), h('span', null, it.title)));
  if (it.via && it.via !== 'dashboard') li.append(h('div', { class: 'tray__said' }, 'Answered in the terminal', it.choice ? [': ', h('q', null, it.choice)] : ''));
  else if (it.action === 'drop') li.append(h('div', { class: 'tray__said' }, 'You said you’re not doing this.'));
  else li.append(h('div', { class: 'tray__said' }, it.choice ? ['Your answer: ', h('q', null, it.choice)] : 'You sent a note', it.note && it.choice ? ' + a note' : ''));
  if (it.stage === 'grace' || it.stage === 'sending') {
    const newest = S.tray.find((t) => t.stage === 'grace') === it;
    li.append(h('div', { class: 'grace' }, ring(NOW() - (it.graceEnd - GRACE)), h('span', { 'data-grace': it.key }, `Sending in ${Math.ceil((it.graceEnd - NOW()) / 1000)}s`), h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn btn--sm', onclick: () => undo(it.key), 'aria-keyshortcuts': newest ? 'u' : null }, 'Undo', newest ? h('kbd', null, 'u') : null)));
  } else if (it.stage === 'held') {
    li.append(h('div', { class: 'offline-q' }, ico('off', 'ico--sm'), h('span', null, 'Kept here. Goes out when the server is back.'), h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn btn--sm', onclick: () => undo(it.key) }, 'Undo')));
  } else if (it.stage === 'failed') {
    li.append(h('div', { class: 'tray__fail' }, ico('alert', 'ico--sm'), h('span', null, h('b', null, 'Didn’t go through. '), it.reason), h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { setView('now'); goTo(it.id); } }, 'Open it')));
  } else {
    li.append(h('ol', { class: 'steps', 'aria-label': 'Progress' }, ['Sent', 'Firstmate has it', it.action === 'drop' ? 'Closed' : 'Done'].map((l) => h('li', null, h('i'), l))));
  }
  return li;
}
// Toggle classes on the existing step dots so their transitions run; add the outcome once.
function patchSteps(li, it) {
  const st = it.stage;
  const ok = [true, st === 'seen' || st === 'done', st === 'done'];
  $$('.steps > li', li).forEach((s, i) => { s.className = ok[i] ? 'is-done' : (i === 0 || ok[i - 1]) ? 'is-now' : ''; });
  if (st === 'done' && it.outcome && !$('.tray__out', li)) {
    const o = it.outcome;
    const out = h('div', { class: 'tray__out' }, ico('check-c', 'ico--sm'), h('span', null, o.noted ? 'Noted: ' : null, o.who ? [actor(o.who, 'actor--inline'), ' '] : null, inline(o.text)));
    li.append(out); expand(out);
  }
}
// The receipt restates the chosen option's actor, so it can never contradict the answer.
// Firstmate's own outcome line wins when it wrote one.
function outcomeFor(it, rec) {
  if (rec && rec.outcome) return { who: null, text: voice(rec.outcome) };
  if (it.action === 'drop') return { who: null, text: 'Closed. Nothing more happens.' };
  const a = it.ask;
  if (!it.choice) return { who: 'firstmate', text: 'read your note and acted on it.' };
  const o = a.options.find((x) => x.label === it.choice || x.raw === it.raw);
  const w = whoOf(o);
  if (w.who === 'you') return { who: 'you', text: /Firstmate/.test(w.text) ? w.text.replace(/\.?$/, '.') : `${w.text.replace(/\.$/, '')}. Firstmate won’t act.`, noted: true };
  if (w.who === 'nobody') return { who: 'nobody', text: w.text, noted: true };
  if (w.who === 'firstmate') return { who: 'firstmate', text: w.text };
  return { who: null, text: `Firstmate has your answer, “${it.choice}”. The option didn’t say who acts.` };
}
function renderWaits() {
  const list = $('#waits');
  const ws = S.waits;
  $('#waitN').textContent = ws.length || '';
  $('#waitEmpty').hidden = ws.length > 0;
  list.parentElement.hidden = ws.length === 0;
  const max = S.waitsOpen ? ws.length : 4;
  keepFocus(list, () => reconcile(list, ws.slice(0, max), (w) => w.id, (w) => JSON.stringify([w.checked, w.what, w.refs.length, w.facts, w.context, w.request, S.waitLocal[w.id] || null]), waitItem), () => $('#waitH'));
  const more = $('#waitMore');
  more.hidden = ws.length <= 4;
  more.textContent = S.waitsOpen ? 'Show fewer' : `Show ${ws.length - 4} more`;
  more.onclick = () => { S.waitsOpen = !S.waitsOpen; renderWaits(); };
  // Backlog items set to come back on a date wait here too: nothing is asked of the captain until then.
  const dated = S.backlog.filter((it) => it.dated).sort((x, y) => x.dated - y.dated);
  const dl = $('#waitDated');
  dl.hidden = !dated.length;
  dl.replaceChildren(...dated.map((it) => h('li', { 'data-key': it.id }, ico('clock', 'ico--sm'), h('span', { class: 'dated__t' }, it.title), h('span', { class: 'dated__d' }, `Comes back ${dayLabel(it.dated)}`))));
  $('#waitEmpty').hidden = ws.length + dated.length > 0;
  list.parentElement.hidden = ws.length + dated.length === 0;
}
function initials(name) {
  const words = String(name).split(/\s+/).filter((x) => x && !/^(the|a|an|and|of)$/i.test(x));
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
}
// "acme-infra 5678" stays on one line.
function keepRefs(text) { return String(text).split(/([\w.]+(?:-[\w.]+)+ #?\d+)/).map((p, i) => i % 2 ? h('span', { class: 'nw' }, p) : p); }
const avatarTone = (name) => 2 + ([...name].reduce((s, c) => s + c.charCodeAt(0), 0) % 5);
function waitItem(w) {
  const key = w.id;
  const open = S.openWaits.has(key);
  const age = NOW() - w.since;
  const names = w.who.map((n, i) => [i ? (i === w.who.length - 1 ? ' and ' : ', ') : '', h('b', null, i ? n : cap(n))]);
  const row = h('button', { type: 'button', class: 'wait__row', 'aria-expanded': String(open), 'data-f': 'row' },
    h('span', { class: 'avatar avatar--' + avatarTone(w.who[0]), 'aria-hidden': 'true' }, initials(w.who[0])),
    h('span', { class: 'wait__s' }, names, h('span', { class: 'wait__sep', 'aria-hidden': 'true' }, ' · '), h('span', { class: 'sr-only' }, ', '), keepRefs(w.what)),
    h('span', { class: 'wait__age' + (age > DAY ? ' stale' : '') }, h('span', { 'data-dur': w.since }, dur(age)), ' ', ico('chev', 'ico--sm chev')));
  const more = h('div', { class: 'wait__more', hidden: !open }, h('div', { class: 'wait__more-in' },
    w.context ? h('p', { class: 'wait__ctx' }, inline(w.context)) : null,
    w.facts?.length ? h('div', { class: 'facts wait__facts' }, w.facts.map(([t, l]) => h('span', { class: 'fact' + (t ? ' fact--' + t : '') }, l))) : null,
    h('dl', { class: 'kv' }, h('dt', null, 'Waiting since'), h('dd', null, when(w.since)), h('dt', null, 'Last checked'), h('dd', null, w.checked ? `${when(w.checked)} (${ago(w.checked)})` : `${when(w.since)}, when Firstmate asked`), w.next ? [h('dt', null, 'Then'), h('dd', null, w.next)] : null),
    waitButtons(w)));
  row.onclick = () => {
    const nowOpen = !S.openWaits.has(key);
    nowOpen ? S.openWaits.add(key) : S.openWaits.delete(key);
    row.setAttribute('aria-expanded', String(nowOpen));
    fold(more, nowOpen);
  };
  return h('li', { class: 'wait' + (S.waitLocal[w.id]?.stage === 'grace' ? ' wait--leaving' : ''), 'data-wid': w.id }, row, w.refs.length ? h('div', { class: 'wait__refs' }, w.refs.map(linkChip)) : null, waitStatus(w), more);
}
// Check now and Stop waiting send the same kind of inbox note as Start now; firstmate's
// reply comes back through fm-inbox.sh reply and shows on the row.
function waitButtons(w) {
  const loc = S.waitLocal[w.id];
  const r = w.request;
  const checking = (loc && loc.stage === 'sending' && loc.verb === 'check') || (r && r.verb === 'check' && !r.reply);
  const stopping = (loc && loc.verb === 'stop') || (r && r.verb === 'stop');
  if (stopping) return null;
  return h('div', { class: 'wait__actions' },
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'check', disabled: checking ? '' : null, onclick: () => waitAct(w, 'check') }, ico('flight', 'ico--sm'), checking ? 'Checking…' : 'Check now'),
    h('button', { type: 'button', class: 'btn btn--sm btn--quiet', 'data-f': 'stop', onclick: () => waitAct(w, 'stop') }, 'Stop waiting'));
}
function waitStatus(w) {
  const loc = S.waitLocal[w.id];
  const r = w.request;
  const box = (cls, icon, ...kids) => h('div', { class: 'wait__req ' + cls, role: 'status' }, ico(icon, 'ico--sm'), h('div', { class: 'grow' }, ...kids));
  if (loc && loc.stage === 'grace') {
    return box('', 'hourglass', h('b', null, 'Stopping in ', h('span', { 'data-wgrace': w.id }, Math.ceil((loc.end - NOW()) / 1000) + 's'), '. '), 'Firstmate stops watching this.',
      h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'undo', onclick: () => waitUndo(w.id) }, 'Undo'));
  }
  if (loc && loc.stage === 'failed') {
    return box('wait__req--warn', 'alert', h('b', null, 'Firstmate didn’t get it, so nothing was sent. '), h('span', { class: 'wait__why', title: loc.reason }, loc.server ? 'Firstmate’s inbox didn’t take it.' : 'The dashboard server isn’t answering.'), ' ',
      h('button', { type: 'button', class: 'btn btn--sm', onclick: () => waitAct(w, loc.verb) }, 'Try again'));
  }
  if (loc && loc.stage === 'sending') return box('', 'send', loc.verb === 'stop' ? 'Telling Firstmate to stop waiting…' : 'Asking Firstmate to check…');
  if (!r) return null;
  const at = Date.parse(r.at);
  if (r.verb === 'stop') return box('', 'check-c', r.acknowledged ? 'Firstmate has it and is stopping this wait.' : `Sent at ${time(at)}: stop waiting.`);
  if (!r.acknowledged && NOW() - at > LATE_MS) {
    return box('wait__req--warn', 'alert', `You asked for a check at ${time(at)}; not picked up after ${dur(NOW() - at)}.`,
      h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'nudge', disabled: r.nudged_at && NOW() - Date.parse(r.nudged_at) < 60000 ? '' : null, onclick: () => waitNudge(w) }, r.nudges ? 'Nudge again' : 'Nudge Firstmate'));
  }
  if (!r.reply) return box('', 'flight', r.acknowledged ? 'Firstmate is checking it now.' : `Check asked at ${time(at)}. Waiting for Firstmate to pick it up.`);
  if (r.checked === false) return box('wait__req--warn', 'alert', h('b', null, 'Firstmate couldn’t check it. '), inline(voice(r.reply.replace(/^Couldn[’']t check:\s*/i, '').replace(/^./, (c) => c.toUpperCase()))), ' Last good check: ', w.checked ? `${when(w.checked)} (${ago(w.checked)})` : 'never.');
  return box('wait__req--ok', 'check-c', h('b', null, `Checked ${w.checked ? time(w.checked) : time(at)}: `), inline(voice(r.reply)));
}
let waitTick = 0;
async function waitAct(w, verb) {
  if (verb === 'stop') {
    S.waitLocal[w.id] = { verb, stage: 'grace', end: NOW() + GRACE };
    renderWaits();
    announce(`Stopping the wait on ${andList(w.who)} in 4 seconds. Press Undo to keep it.`);
    if (!waitTick) waitTick = setInterval(() => {
      let live = false;
      for (const [id, l] of Object.entries(S.waitLocal)) {
        if (l.stage !== 'grace') continue;
        live = true;
        const el = $(`[data-wgrace="${CSS.escape(id)}"]`); if (el) el.textContent = Math.max(0, Math.ceil((l.end - NOW()) / 1000)) + 's';
        if (NOW() >= l.end) { l.stage = 'sending'; const ww = S.waits.find((x) => x.id === id); if (ww) sendWait(ww, 'stop'); }
      }
      if (!live) { clearInterval(waitTick); waitTick = 0; }
    }, 250);
    return;
  }
  S.waitLocal[w.id] = { verb, stage: 'sending' };
  renderWaits();
  sendWait(w, verb);
}
function waitUndo(id) { delete S.waitLocal[id]; renderWaits(); announce('Kept. Nothing was sent.'); $(`[data-wid="${CSS.escape(id)}"] .wait__row`)?.focus(); }
async function sendWait(w, verb) {
  const request = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  let res = null;
  try { res = await post('/api/work', { task: w.task, request, verb }); } catch { res = null; }
  if (!res || !res.ok) {
    S.waitLocal[w.id] = { verb, stage: 'failed', server: !!res, reason: res ? noFlags(String(res.body.error || res.status)).replace(/^firstmate did not receive it: /, '').replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, '.') : 'Firstmate’s server isn’t answering.' };
  } else {
    delete S.waitLocal[w.id];
    w.request = { ...res.body.work, verb };
    if (res.body.work.reused) toast(`You already asked at ${time(Date.parse(res.body.work.at))}. It’s the same request.`);
  }
  renderWaits();
}
async function waitNudge(w) {
  let res = null;
  try { res = await post('/api/work/nudge', { task: w.task, verb: w.request.verb }); } catch { res = null; }
  toast(res && res.ok ? 'Nudged. It’s the same request, so Firstmate checks once.' : 'Firstmate’s server isn’t answering. Nothing was sent.', res && res.ok ? undefined : { tone: 'warn' });
}
function renderSnoozed() {
  const p = $('#snzPanel');
  p.hidden = !S.snoozed.length;
  $('#snzN').textContent = S.snoozed.length || '';
  keepFocus($('#snz'), () => $('#snz').replaceChildren(...S.snoozed.map((s) => h('li', { class: 'snz__item', 'data-key': s.ask.id }, h('span', { class: 'snz__t' }, h('span', { class: 'snz__title' }, s.ask.title), h('span', { class: 'snz__at' }, 'back ' + when(s.until))),
    h('button', { type: 'button', class: 'btn btn--sm', onclick: () => unsnooze(s.ask.id), 'aria-label': 'Bring back now: ' + s.ask.title }, 'Bring back')))), () => $('#stage .q__title'));
}
function saidOf(ans) {
  const where = ans.via && ans.via !== 'dashboard' ? ' in the terminal' : '';
  if (ans.action === 'drop') return `You said not to do it${where}`;
  if (ans.choice) return `You chose “${ans.choice}”${where}`;
  if (ans.note) return `You wrote “${ans.note}”${where}`;
  return `You answered${where}`;
}
// Decisions come from the ask records (the server folds them into Done), so a reload keeps them.
function todaysDecisions() {
  const k = dayKey(NOW());
  const seen = new Set();
  const out = [];
  const add = (id, title, ans, outcome, links, at) => {
    const t = voice(title).replace(/^Q\d+\s+/, '');
    if (seen.has(id) || seen.has(t) || /^\s*\[TEST\]/i.test(t)) return;
    seen.add(id); seen.add(t);
    out.push({ at, id, title: t, said: saidOf(ans), outcome: outcome ? voice(outcome) : null, links: links || [] });
  };
  for (const r of S.snap ? S.snap.asks : []) {
    if (!r.answer || r.answer.action === 'later' || r.kind === 'wait' || (r.status !== 'answered' && r.status !== 'closed')) continue;
    const at = Date.parse(r.answer.at || r.closed_at);
    if (dayKey(at) === k) add(r.id, r.title, r.answer, r.outcome, r.links, at);
  }
  for (const d of S.done) if (d.source === 'ask' && d.answer && dayKey(Date.parse(d.answer.at || d.at)) === k) add(d.ask, d.title, d.answer, d.detail, d.links, Date.parse(d.answer.at || d.at));
  return out.sort((a, b) => b.at - a.at);
}
// Asks Firstmate closed without needing an answer: shown as finished work, not as your decisions.
function closedWithoutYou() {
  const k = dayKey(NOW());
  return S.done.filter((d) => d.source === 'ask' && !d.answer && dayKey(Date.parse(d.at)) === k)
    .map((d) => ({ at: d.at, who: 'firstmate', text: `Closed “${voice(d.title.replace(/^Q\d+\s+/, ''))}” without needing you${d.detail ? ': ' + voice(d.detail).replace(/^(?!Firstmate\b|[A-Z]{2})./, (c) => c.toLowerCase()) : '.'}`, refs: (d.links || []).slice(0, 3).map(refFrom) }));
}
function dedupe(arr, key) { const seen = new Set(); return arr.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); }
function renderToday() {
  const dec = todaysDecisions().length;
  $('#today').replaceChildren(
    todayTile(dec, dec === 1 ? 'decision' : 'decisions', 'decisions'),
    todayTile(mergedToday().length, 'PRs merged', 'merged'),
    todayTile(finishedToday().length, 'jobs finished', 'finished'));
}
function todayTile(n, label, anchor) {
  return h('a', { href: '#done', onclick: (e) => { e.preventDefault(); S.doneRange = 'today'; setView('done'); renderDone(); later(() => $('#d-' + anchor)?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }), 60); } }, h('span', { class: 'today__n' }, n), h('span', { class: 'today__l' }, label));
}

/* ================= backlog ================= */
const GROUPS = [
  { id: 'call', t: 'Waiting on your call', s: 'Waiting on your call', d: 'Firstmate can’t move these without you. Nothing is urgent.' },
  { id: 'late', t: 'Sent, not picked up yet', s: 'Not picked up yet', d: 'You asked Firstmate to start these. Nudge it if it’s been a while.' },
  { id: 'ready', t: 'Ready to start', s: 'Ready to start', d: 'Nothing blocks these. Start one when you want it moving.' },
  { id: 'working', t: 'Being worked on', s: 'Being worked on', d: 'A worker has these. Nothing needed from you.' },
  { id: 'later', t: 'Waiting on a date, other work or someone else', s: 'Waiting on something else', d: 'Firstmate brings these back when the date comes, the other work lands or the person gets back.' },
];
function groupOf(it) {
  if (it.state === 'flight') return 'working';
  if (it.work && it.work.stage === 'late') return 'late';
  if (it.state === 'held' && !it.dated) return 'call';
  if (it.work) return 'ready';
  if (it.dated || it.gate || it.person) return 'later';
  return 'ready';
}
function itemSig(it) { return JSON.stringify([groupOf(it), it.title, it.lines, it.gate, it.age, it.summary, it.fields, it.refs.length, it.work ? [it.work.stage, it.work.nudges, it.work.reply] : '']); }
function renderBacklog() {
  const root = $('#blGroups');
  const q = S.blQuery.trim().toLowerCase();
  const projects = [...new Set(S.backlog.map((it) => it.project))].sort();
  renderBlTools(projects);
  const match = (it) => (!S.blProject || it.project === S.blProject) && (!q || [it.title, it.summary, it.project, it.id, ...(it.lines || []).flat()].join(' ').toLowerCase().includes(q));
  const items = S.backlog.filter(match);
  renderBlRail(projects, match);
  const count = (g) => S.backlog.filter((it) => groupOf(it) === g).length;
  const sub = [plural(S.backlog.length, 'item')];
  if (count('call')) sub.push(`${count('call')} waiting on your call`);
  if (count('late')) sub.push(`${count('late')} not picked up`);
  sub.push(`${count('working')} being worked on`);
  $('#blSub').textContent = S.backlog.length ? sub.join(' · ') : 'Nothing queued';
  if (!S.backlog.length) {
    root.replaceChildren(h('div', { class: 'panel clear' }, h('div', { class: 'clear__mark' }, ico('inbox')), h('h2', { class: 'clear__t' }, 'The backlog is empty'),
      h('p', { class: 'clear__s' }, 'Work you hand Firstmate that can’t start straight away waits here, with what it’s waiting on and what happens next.')));
    return;
  }
  if (!items.length && !S.blReceipts.length) {
    root.replaceChildren(h('div', { class: 'panel clear' }, h('h2', { class: 'clear__t' }, `Nothing matches “${S.blQuery || S.blProject}”`),
      h('p', { class: 'clear__s' }, h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { S.blQuery = ''; S.blProject = ''; $('#blSearch').value = ''; renderBacklog(); $('#blSearch').focus(); } }, 'Clear the search'))));
    return;
  }
  if (!root.querySelector('section.group')) root.replaceChildren();
  const groups = GROUPS.map((g) => {
    const gi = items.filter((it) => groupOf(it) === g.id);
    const rc = S.blReceipts.filter((r) => r.group === g.id);
    return { g, gi, rc };
  }).filter((x) => x.gi.length || x.rc.length);
  keepFocus(root, () => {
    const secs = reconcile(root, groups, (x) => 'grp-' + x.g.id, () => 'g', (x) => h('section', { class: 'group', 'aria-labelledby': 'g-' + x.g.id },
      h('div', { class: 'group__h' }, h('h2', { class: 'group__t', id: 'g-' + x.g.id, tabindex: '-1' }, x.g.t), h('span', { class: 'count' }), h('span', { class: 'group__d' }, x.g.d)),
      h('ul', { class: 'items' }), h('button', { type: 'button', class: 'panel__more', 'data-f': 'more', hidden: true })));
    secs.forEach((sec, i) => {
      const { g, gi, rc } = groups[i];
      $('.count', sec).textContent = gi.length;
      const open = S.blOpenGroups.has(g.id) || q || S.blProject;
      const entries = gi.slice(0, open ? gi.length : 6).map((it) => ({ kind: 'item', it }));
      rc.forEach((r) => entries.splice(Math.min(r.pos, entries.length), 0, { kind: 'rc', r }));
      reconcile($('.items', sec), entries, (e) => e.kind === 'item' ? e.it.id : e.r.key, (e) => e.kind === 'item' ? itemSig(e.it) : 'rc', (e) => e.kind === 'item' ? itemEl(e.it) : receiptEl(e.r));
      const more = $('.panel__more', sec);
      more.hidden = !(gi.length > 6 && !q && !S.blProject);
      more.textContent = open ? 'Show fewer' : `Show ${gi.length - 6} more`;
      more.onclick = () => { open ? S.blOpenGroups.delete(g.id) : S.blOpenGroups.add(g.id); renderBacklog(); };
    });
  }, () => $('#blGroups .group__t'));
}
// Each piece of blocking work jumps to its own row while it is still in the backlog.
function blockerLine(it) {
  const parts = it.blockers.map((x) => {
    const b = S.backlog.find((y) => y.id === x.id);
    return b ? h('a', { href: '#bl-' + b.id, class: 'blk', onclick: (e) => { e.preventDefault(); jumpToItem(b.id); } }, b.title) : h('span', null, voice(x.title || x.id));
  });
  return ['Other work: ', parts.map((p, i) => [i ? (i === parts.length - 1 ? ' and ' : ', ') : '', p])];
}
function flashEl(el) { el.classList.remove('is-flash'); void el.offsetWidth; el.classList.add('is-flash'); later(() => el.classList.remove('is-flash'), 1700); }
function jumpToItem(id) {
  let el = $('#bl-' + CSS.escape(id));
  if (!el) {
    const b = S.backlog.find((y) => y.id === id);
    if (!b) return;
    S.blQuery = ''; S.blProject = ''; $('#blSearch').value = ''; S.blOpenGroups.add(groupOf(b));
    renderBacklog();
    el = $('#bl-' + CSS.escape(id));
  }
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
  if (!el.hasAttribute('tabindex')) el.tabIndex = -1;
  el.focus({ preventScroll: true });
  flashEl(el);
}
function jumpToGroup(id) {
  const t = $('#g-' + id);
  if (!t) return;
  t.closest('section').scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' });
  t.focus({ preventScroll: true });
}
function railPanel(key, title, n, ...body) {
  return h('section', { class: 'panel', 'aria-labelledby': key, 'data-key': key },
    h('div', { class: 'panel__h' }, h('h2', { class: 'panel__t', id: key }, title), n != null ? h('span', { class: 'panel__n' }, n) : null), body);
}
// The backlog's side column: where things stand, a project filter and what finished lately.
function renderBlRail(projects, match) {
  const rail = $('#blRail');
  if (!S.backlog.length) { rail.replaceChildren(); return; }
  const shown = S.backlog.filter(match);
  const glance = GROUPS.map((g) => ({ g, n: shown.filter((it) => groupOf(it) === g.id).length })).filter((x) => x.n);
  const jump = railPanel('blGlanceH', 'At a glance', null, h('ul', { class: 'jump' }, glance.map(({ g, n }) => h('li', { 'data-key': 'j-' + g.id },
    h('a', { href: '#g-' + g.id, class: 'jump__a jump--' + g.id, onclick: (e) => { e.preventDefault(); jumpToGroup(g.id); } },
      h('span', { class: 'jump__ico' }, ico(g.id === 'later' ? 'hourglass' : G_ICO[g.id], 'ico--sm')), h('span', { class: 'jump__t' }, g.s), h('span', { class: 'jump__n' }, n))))));
  const counts = projects.map((p) => [p, S.backlog.filter((it) => it.project === p).length]).sort((a, b) => b[1] - a[1] || String(a[0] || '').localeCompare(String(b[0] || '')));
  const top = S.blProjAll || counts.length <= 6 ? counts : counts.slice(0, 5);
  if (S.blProject && !top.some(([p]) => p === S.blProject)) top.push(counts.find(([p]) => p === S.blProject));
  const projMore = counts.length > 6 ? h('button', { type: 'button', class: 'panel__more', 'data-f': 'projmore', onclick: () => { S.blProjAll = !S.blProjAll; renderBacklog(); } }, S.blProjAll ? 'Show fewer' : `Show ${counts.length - top.length} more`) : null;
  const proj = projects.length > 1 ? railPanel('blProjH', 'Projects', null, h('ul', { class: 'jump' }, [['', S.backlog.length], ...top].map(([p, n]) => h('li', { 'data-key': 'p-' + p },
    h('button', { type: 'button', class: 'jump__a', 'aria-pressed': String((S.blProject || '') === p), onclick: () => { S.blProject = S.blProject === p ? '' : p; const sel = $('#blProject'); if (sel) sel.value = S.blProject; renderBacklog(); } },
      h('span', { class: 'jump__t' }, p === '' ? 'All projects' : p || 'No project'), h('span', { class: 'jump__n' }, n))))), projMore) : null;
  const fin = S.done.filter((d) => (d.source === 'backlog' || d.source === 'report') && NOW() - Date.parse(d.at) < 7 * DAY).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 3);
  const recent = railPanel('blRecentH', 'Finished lately', null,
    fin.length ? h('ul', { class: 'mini' }, fin.map((d) => h('li', { class: 'mini__i' }, h('span', { class: 'mini__t' }, inline(d.source === 'backlog' ? voice(d.headline || d.title) : cleanReport(d.title), { sha: 'drop' })),
      h('span', { class: 'mini__at' }, d.day_only ? ageOf(Date.parse(d.at)) : when(Date.parse(d.at)))))) : h('p', { class: 'panel__empty' }, 'Nothing finished in the last week.'),
    h('button', { type: 'button', class: 'panel__more', 'data-f': 'todone', onclick: () => { S.doneRange = '7d'; setView('done'); renderDone(); } }, 'See everything in Done'));
  keepFocus(rail, () => rail.replaceChildren(...[jump, proj, recent].filter(Boolean)), () => $('#blSearch'));
}
function renderBlTools(projects) {
  let sel = $('#blProject');
  if (!sel) {
    sel = h('select', { id: 'blProject', name: 'project', class: 'select', 'aria-label': 'Project' });
    sel.onchange = () => { S.blProject = sel.value; renderBacklog(); };
    $('#view-backlog .tools').append(h('label', { class: 'selectwrap' }, h('span', { class: 'sr-only' }, 'Project'), sel));
  }
  sel.replaceChildren(h('option', { value: '' }, 'All projects'), ...projects.map((p) => h('option', { value: p }, p)));
  sel.value = S.blProject;
  sel.parentElement.hidden = projects.length < 4;
}
const G_ICO = { call: 'decide', late: 'send', ready: 'layers', working: 'flight' };
function itemEl(it) {
  const g = groupOf(it);
  const li = h('li', { class: 'item item--' + g, id: 'bl-' + it.id, 'data-id': it.id });
  const icon = g === 'later' ? (it.dated ? 'clock' : 'hourglass') : G_ICO[g];
  li.append(h('div', { class: 'item__ico', 'aria-hidden': 'true' }, ico(icon)));
  const meta = [it.project ? h('span', null, 'in ', h('b', null, it.project)) : null, it.age ? h('span', { class: 'age' + (it.old ? ' age--old' : '') }, it.age) : null,
    h('span', { class: 'qid', title: 'Use this id in the terminal' }, it.id)];
  if (it.dated) meta.push(h('span', { class: 'pill' }, ico('clock', 'ico--xs'), 'back on ' + dayLabel(it.dated)));
  const lines = it.lines || [];
  li.append(h('div', { class: 'item__main' },
    h('div', { class: 'item__head' }, h('h3', { class: 'item__t' }, it.title), actionBtn(it, g)),
    h('div', { class: 'item__meta' }, meta),
    it.summary ? h('p', { class: 'item__s' }, inline(it.summary)) : null,
    lines.length ? h('dl', { class: 'item__lines' }, lines.map(([k, v]) => [h('dt', null, k), h('dd', null, it.blockers && k === 'Waiting on' ? blockerLine(it) : inline(v))])) : null,
    it.refs?.length ? h('div', { class: 'reflist item__refs' }, it.refs.map(refChip)) : null,
    hints(it)));
  if (it.work) li.append(trackBox(it));
  return li;
}
function receiptEl(r) {
  const li = h('li', { class: 'item item--receipt', 'data-rc': r.key });
  li.append(h('div', { class: 'item__ico', 'aria-hidden': 'true' }, ico(r.undo ? 'check-c' : 'check-c')),
    h('div', { class: 'rcpt' }, h('span', { class: 'rcpt__t' }, r.text), h('span', { class: 'grow' }),
      r.target ? h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'show', onclick: () => jumpTo(r.target) }, 'Show it') : null,
      r.undo ? h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'undo', onclick: r.undo }, 'Undo') : null,
      h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Dismiss', 'data-f': 'dismiss', onclick: () => dropReceipt(r) }, ico('x', 'ico--sm'))));
  return li;
}
function dropReceipt(r) {
  const el = $(`[data-key="${CSS.escape(r.key)}"]`);
  const nxt = el && (el.nextElementSibling || el.previousElementSibling);
  S.blReceipts = S.blReceipts.filter((x) => x !== r);
  if (nxt) { nxt.tabIndex = -1; nxt.focus({ preventScroll: true }); } else $('#blSearch').focus({ preventScroll: true });
  collapse(el).then(() => renderBacklog());
}
function addReceipt(r, h0) {
  S.blReceipts = S.blReceipts.filter((x) => x.key !== r.key);
  S.blReceipts.push(r);
  renderBacklog();
  const el = $(`[data-key="${CSS.escape(r.key)}"]`);
  if (el && h0 && !reduced()) { el.style.overflow = 'hidden'; el.animate([{ height: h0 + 'px', opacity: 0.4 }, { height: el.offsetHeight + 'px', opacity: 1 }], { duration: 260, easing: EASE }).finished.then(() => { el.style.overflow = ''; }).catch(() => {}); }
  ($('[data-f="show"]', el) || $('[data-f="undo"]', el) || $('[data-f="dismiss"]', el))?.focus({ preventScroll: true });
}
function hints(it) {
  const out = [];
  const fl = it.fields;
  if (fl && fl.may_be_done && it.state !== 'flight' && !it.work) out.push(h('div', { class: 'hint hint--warn' }, ico('info', 'ico--sm'), h('div', null, h('b', null, 'This may already be done. '), inline(voice(fl.may_be_done)),
    h('div', { class: 'hint__btn' }, h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'close', onclick: (e) => openAsk(it, e.currentTarget, 'close') }, 'Ask Firstmate to close it')))));
  else if (it.updated && it.state === 'queued' && NOW() - it.updated > 7 * DAY) out.push(h('div', { class: 'hint' }, ico('clock', 'ico--sm'), h('div', null, `Firstmate last updated this note on ${dayLabel(it.updated)}, so it may be out of date.`)));
  else if (!fl && it.state !== 'flight') out.push(h('div', { class: 'hint hint--quiet' }, ico('info', 'ico--sm'), h('div', null, 'Filed before plain notes, so this shows the note as written.')));
  if (it.work && it.work.reply && it.work.verb === 'start') out.push(h('div', { class: 'hint' }, ico('wave', 'ico--sm'), h('div', null, h('b', null, 'Firstmate replied: '), inline(voice(it.work.reply)))));
  return out.length ? h('div', { class: 'hints' }, out) : null;
}
function actionBtn(it, g) {
  if (it.work && it.work.stage === 'ready') return h('button', { type: 'button', class: 'btn btn--sm btn--call', 'data-f': 'act', onclick: () => answerInNow(it) }, ico('decide', 'ico--sm'), 'Answer in Now');
  if (it.work) return null;
  if (g === 'call') {
    if (S.asks.some((a) => a.task === it.id)) return h('button', { type: 'button', class: 'btn btn--sm btn--call', 'data-f': 'act', onclick: () => answerInNow(it) }, ico('decide', 'ico--sm'), 'Answer in Now');
    return h('button', { type: 'button', class: 'btn btn--sm btn--call', 'data-f': 'act', 'aria-expanded': 'false', onclick: (e) => openAsk(it, e.currentTarget, 'decide') }, ico('decide', 'ico--sm'), 'Decide now');
  }
  if (g === 'ready') return h('button', { type: 'button', class: 'btn btn--sm startbtn', 'data-f': 'act', 'aria-expanded': 'false', onclick: (e) => openStart(it, e.currentTarget) }, ico('play', 'ico--sm'), 'Start now');
  if (g === 'later' && it.gate && !it.dated) return h('button', { type: 'button', class: 'btn btn--sm btn--quiet startbtn', 'data-f': 'act', 'aria-expanded': 'false', onclick: (e) => openStart(it, e.currentTarget) }, 'Start anyway');
  return null;
}
function answerInNow(it) {
  const a = S.asks.find((x) => x.task === it.id);
  setView('now');
  if (!a) return;
  if (S.mode === 'all') { later(() => goTo(a.id), 60); return; }
  S.curId = a.id; swapStage(1);
}
function jumpTo(id) {
  const el = $('#bl-' + CSS.escape(id)); if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
  el.tabIndex = -1; el.focus({ preventScroll: true });
  if (!reduced()) el.animate([{ boxShadow: '0 0 0 2px var(--accent-line)' }, { boxShadow: 'var(--shadow-1)' }], { duration: 1400, delay: 250, easing: 'ease-out' });
}
const ASK_COPY = {
  decide: {
    title: (it) => (it.question ? 'Turn this into a question?' : 'Ask Firstmate to write the question?'),
    sub: (it) => (it.question
      ? `Firstmate turns its ${plural(it.question.options, 'written choice')} into a question card in Now. You answer it there.`
      : 'No question has been written for this item yet. Firstmate writes one from the item’s notes, with choices, and it appears in Now.'),
    place: 'What do you want to decide? (optional)', go: 'Ask for the question', msg: 'make this a question now',
  },
  close: {
    title: () => 'Close this as already done?',
    sub: () => 'Firstmate checks the evidence first. If the work really is done it closes the item and tells you; if not, it updates the note.',
    place: 'Anything to add? (optional)', go: 'Ask to close it', msg: 'close this if it is already done',
  },
};
function openAsk(it, btn, verb) {
  const li = btn.closest('.item');
  if ($('.startbox', li)) return;
  const c = ASK_COPY[verb];
  btn.hidden = true;
  const ta = h('textarea', { rows: '1', name: 'ask-note', placeholder: c.place, 'aria-label': 'Note for Firstmate' });
  const pre = h('pre', null, '');
  const msg = () => `Captain from the dashboard: ${c.msg} [backlog ${it.id}] ${it.full} | comment: ${ta.value.trim() || '(none)'}`;
  ta.oninput = () => { pre.textContent = msg(); };
  const go = h('button', { type: 'button', class: 'btn btn--primary btn--sm' }, ico('send', 'ico--sm'), c.go, h('kbd', null, '⌘↵'));
  const cancel = h('button', { type: 'button', class: 'btn btn--quiet btn--sm' }, 'Cancel');
  const box = h('div', { class: 'startbox' }, h('div', { class: 'startbox__in' },
    h('p', { class: 'startbox__t' }, c.title(it)), h('p', { class: 'startbox__s' }, c.sub(it)), ta,
    h('details', { class: 'recv' }, h('summary', null, 'What Firstmate receives'), pre),
    h('div', { class: 'actions startbox__actions' }, go, cancel)));
  pre.textContent = msg();
  li.append(box); expand(box); ta.focus();
  const close = () => { collapse(box, { duration: 180 }).then(() => { btn.hidden = false; btn.focus(); }); };
  cancel.onclick = close;
  go.onclick = () => startIt(it, ta.value.trim(), li, box, verb);
  box.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go.click(); } };
}
function openStart(it, btn) {
  const li = btn.closest('.item');
  if ($('.startbox', li)) return;
  btn.hidden = true;
  const msg = () => `Captain from the dashboard: work on this now [backlog ${it.id}] ${it.full} | comment: ${ta.value.trim() || '(none)'}`;
  const ta = h('textarea', { rows: '1', name: 'start-note', placeholder: 'Anything the worker should know? (optional)', 'aria-label': 'Note for the worker', 'data-f': 'startnote' });
  const pre = h('pre', null, '');
  ta.oninput = () => { pre.textContent = msg(); it.startNote = ta.value; };
  ta.value = it.startNote || '';
  const go = h('button', { type: 'button', class: 'btn btn--primary btn--sm' }, ico('play', 'ico--sm'), it.gate ? 'Start it anyway' : 'Start it', h('kbd', null, '⌘↵'));
  const cancel = h('button', { type: 'button', class: 'btn btn--quiet btn--sm' }, 'Cancel');
  const box = h('div', { class: 'startbox' }, h('div', { class: 'startbox__in' },
    h('p', { class: 'startbox__t' }, it.gate ? 'Start this before its condition is met?' : 'Start this now?'),
    it.gate ? h('div', { class: 'hint hint--warn startbox__gate' }, ico('alert', 'ico--sm'), h('div', null, it.gate)) : null,
    h('p', { class: 'startbox__s' }, 'Firstmate gets this as a note and hands it to a worker. Each step shows here, and it moves to Being worked on when the worker starts.'),
    ta,
    h('details', { class: 'recv' }, h('summary', null, 'What Firstmate receives'), pre),
    h('div', { class: 'actions startbox__actions' }, go, cancel)));
  pre.textContent = msg();
  li.append(box);
  expand(box);
  ta.focus();
  const close = () => { collapse(box, { duration: 180 }).then(() => { btn.hidden = false; btn.focus(); }); };
  cancel.onclick = close;
  go.onclick = () => startIt(it, ta.value.trim(), li, box);
  box.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go.click(); } };
}
async function startIt(it, note, li, box, verb = 'start') {
  if (it.work || it._starting) return;
  it._starting = true;
  const go = $('.btn--primary', box);
  if (go) { go.disabled = true; go.replaceChildren(h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Sending…'); }
  const request = S.requests[it.id] || (S.requests[it.id] = Math.random().toString(36).slice(2, 12) + Date.now().toString(36));
  let res = null;
  try { res = await post('/api/work', { task: it.id, request, note, verb }); } catch { res = null; }
  it._starting = false;
  if (!res || !res.ok) {
    if (go) { go.disabled = false; go.replaceChildren(ico('play', 'ico--sm'), 'Try again'); }
    toast(res ? `Firstmate didn’t get it: ${friendly(String(res.body.error || res.status), res.status)}` : 'Firstmate’s server isn’t answering. Nothing was sent.', { tone: 'warn' });
    return;
  }
  delete S.requests[it.id];
  const w = res.body.work;
  it.work = { ...w, verb, sentAt: Date.parse(w.at), acked: false, stage: NOW() - Date.parse(w.at) > LATE_MS ? 'late' : 'sent' };
  const h0 = box.offsetHeight;
  const tr = trackBox(it);
  box.replaceWith(tr);
  $('.startbtn', li)?.remove(); $('[data-f="act"]', li)?.remove(); $('[data-f="close"]', li)?.closest('.hint')?.remove();
  if (!reduced()) {
    tr.style.overflow = 'hidden';
    tr.animate([{ height: h0 + 'px' }, { height: tr.offsetHeight + 'px' }], { duration: 240, easing: EASE }).finished.then(() => { tr.style.overflow = ''; }).catch(() => {});
    [...tr.children].forEach((c) => c.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, delay: 90, fill: 'backwards' }));
  }
  li.dataset.sig = itemSig(it);
  tr.tabIndex = -1; tr.focus({ preventScroll: true });
  if (w.reused) toast(`You already asked at ${time(Date.parse(w.at))}. It’s the same request, so the work starts once.`);
  else if (res.body.warning) toast(res.body.warning, { tone: 'warn', sticky: true });
  announce(verb === 'decide' ? `Sent to Firstmate: make ${it.title} a question.` : verb === 'close' ? `Sent to Firstmate: close ${it.title} if done.` : `Sent to Firstmate: start ${it.title}.`);
}
// The worker picked it up: the row moves to Being worked on and leaves a receipt where it was.
function workerStarted(it, prev) {
  const li = $('#bl-' + CSS.escape(it.id));
  const from = groupOf(prev);
  const pos = S.backlog.filter((x) => x !== it && groupOf(x) === from).length;
  addReceipt({ key: 'rc-' + it.id, group: from, pos, target: it.id, text: h('span', null, h('b', null, 'Worker started: '), it.title, '. It’s now under Being worked on.') }, li ? li.offsetHeight : 0);
  const moved = $('#bl-' + CSS.escape(it.id));
  if (moved && !reduced()) moved.animate([{ boxShadow: '0 0 0 2px var(--accent-line)' }, { boxShadow: 'var(--shadow-1)' }], { duration: 1600, easing: 'ease-out' });
  // On the Backlog the in-place receipt says it; elsewhere a toast does.
  if (S.view !== 'backlog') toast(`Worker started: ${it.title}`, { label: 'Show it', fn: () => { setView('backlog'); jumpTo(it.id); } });
  else announce(`Worker started: ${it.title}.`);
  renderHeader();
}
function trackBox(it) { const box = h('div', { class: 'track', role: 'group', 'aria-label': 'Progress of your request' }); fillTrack(box, it); return box; }
function fillTrack(box, it) {
  const w = it.work;
  const late = w.stage === 'late';
  const seen = w.stage === 'seen';
  const ready = w.stage === 'ready';
  const ok = [true, seen || ready, ready];
  let ol = $('ol.steps', box);
  if (!ol) { ol = h('ol', { class: 'steps' }, ['Sent', 'Firstmate has it', { start: 'Worker started', decide: 'Question ready', close: 'Closed or updated' }[w.verb || 'start']].map((l) => h('li', null, h('i'), l))); box.append(ol); }
  $$('li', ol).forEach((s, i) => { s.className = ok[i] ? 'is-done' : (ok[i - 1] && !late) ? 'is-now' : ''; });
  $('.track__note', box)?.remove(); $('.track__late', box)?.remove();
  box.append(h('div', { class: 'track__note' }, `You asked at ${time(w.sentAt)}${w.note ? ', with a note' : ''}.${w.nudged_at ? ` Nudged at ${time(Date.parse(w.nudged_at))}.` : ''}${seen ? ' Firstmate has it.' : ''}`, ready && it.qAsk ? [' ', h('b', null, `${it.qAsk} is ready in Now.`)] : w.reply && w.verb !== 'start' ? [' Firstmate: ', inline(voice(w.reply))] : null));
  // The server takes one nudge a minute; the button rests until then.
  const rest = w.nudged_at ? 60000 - (NOW() - Date.parse(w.nudged_at)) : 0;
  if (late && rest > 0) later(() => { if (box.isConnected && it.work === w) fillTrack(box, it); }, rest + 100);
  if (late) box.append(h('div', { class: 'track__late' }, ico('alert', 'ico--sm'), h('span', { class: 'grow' }, `Not picked up after ${dur(NOW() - w.sentAt)}. Firstmate may be busy with other work.`),
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'nudge', disabled: rest > 0 ? '' : null, onclick: () => nudge(it) }, rest > 0 ? 'Nudged just now' : w.nudges ? 'Nudge again' : 'Nudge Firstmate'),
    h('button', { type: 'button', class: 'btn btn--sm btn--quiet', onclick: () => { copy(w.verb === 'decide' ? `Make backlog item ${it.id} a question` : w.verb === 'close' ? `Close backlog item ${it.id} if it is already done` : `Start backlog item ${it.id} now`); toast('Copied. Paste it into the Firstmate terminal.'); } }, 'Copy for terminal')));
  else if (!seen && !ready) box.append(h('div', { class: 'track__note' }, 'If Firstmate doesn’t pick it up in 10 minutes, you can nudge it here.'));
}
async function nudge(it) {
  const btn = $(`#bl-${CSS.escape(it.id)} [data-f="nudge"]`);
  if (btn) { btn.disabled = true; btn.replaceChildren(h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Nudging…'); }
  let res = null;
  try { res = await post('/api/work/nudge', { task: it.id, verb: it.work.verb || 'start' }); } catch { res = null; }
  if (res && res.ok) {
    it.work = { ...it.work, ...res.body.work, sentAt: Date.parse(res.body.work.at), stage: it.work.stage };
    const box = $(`#bl-${CSS.escape(it.id)} .track`);
    if (box) { fillTrack(box, it); box.tabIndex = -1; box.focus({ preventScroll: true }); }
    toast('Nudged. It’s the same request, so the work can’t start twice.');
    return;
  }
  if (btn) { btn.disabled = false; btn.replaceChildren('Nudge Firstmate'); }
  toast(res ? friendly(String(res.body.error || res.status), res.status).replace(/^./, (c) => c.toUpperCase()) + '.' : 'Firstmate’s server isn’t answering. Nothing was sent.', { tone: 'warn' });
}

/* ================= done ================= */
const isToday = (iso) => dayKey(Date.parse(iso)) === dayKey(NOW());
function prFrom(d) {
  const m = d.title.match(/^(\S+) (\d+): (.*)$/);
  const ticket = d.title.match(/\b[A-Z][A-Z0-9]{1,9}-\d{3,7}\b/)?.[0] || null;
  const repo = m ? VOCAB.short[m[1]] || m[1] : 'PR';
  return { at: d.at, repo, n: m ? m[2] : '', title: (m ? m[3] : d.title).replace(/^[A-Z][A-Z0-9]{1,9}-\d{3,7}:?\s*/, ''), url: d.url, ticket };
}
function mergedToday() { return S.done.filter((d) => d.source === 'github' && isToday(d.at)).map(prFrom); }
function workRefs(d) {
  const refs = [];
  if (d.url) refs.push(refFrom({ url: d.url }));
  if (d.report && d.report.startsWith('/')) refs.push({ kind: 'file', label: d.report.split('/').pop(), path: d.report });
  for (const l of d.links || []) if (!refs.some((r) => (r.url && r.url === l.url) || (r.path && r.path === l.path))) refs.push(refFrom(l));
  return refs;
}
// A done line is one plain sentence (the server's sentence). A long older note is cut at its
// first sentence, with the rest one click away.
function reportText(d) {
  const text = cleanReport(d.sentence || d.title);
  const more = d.sentence && d.more ? cleanReport(d.more) : null;
  return { text, more: more || null };
}
function moreEl(x) {
  if (!x.more) return null;
  const det = h('details', { class: 'log__more' }, h('summary', null, 'The rest of the worker’s note'));
  det.addEventListener('toggle', () => { if (det.open && det.children.length === 1) det.append(h('p', null, inline(x.more, { sha: 'drop' }))); });
  return det;
}
function finishedToday() {
  const work = S.done.filter((d) => (d.source === 'report' || d.source === 'backlog') && isToday(d.at)).map((d) => ({
    at: d.at, who: d.source === 'backlog' ? 'backlog' : d.who, ...(d.source === 'backlog' ? { text: 'Backlog item finished: ' + voice(d.headline || d.title) } : reportText(d)), refs: workRefs(d), dayOnly: !!d.day_only,
  }));
  return dedupe([...work, ...closedWithoutYou()], (f) => f.who + '|' + f.text).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
function doneTodayCount() { return mergedToday().length + finishedToday().length + todaysDecisions().length; }
function renderDone() {
  const body = $('#doneBody');
  const r = S.doneRange;
  $$('#doneRange button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === r)));
  const q = ($('#doneSearch')?.value || '').trim().toLowerCase();
  keepAnchor($('#view-done'), () => keepFocus(body, () => body.replaceChildren(...(r === 'today' ? doneToday(q) : doneRange(r, q))), () => $('#doneSearch')));
  $$('.is-fresh', body).forEach((el) => { if (inView(el, 0)) expand(el, { duration: 240 }); el.classList.remove('is-fresh'); });
  renderDoneRail();
}
function noTime() { return h('span', { class: 'log__notime', title: 'Only the day was recorded' }, '—'); }
// Done's side column: the last seven days at a glance, and what still needs you.
function renderDoneRail() {
  const rail = $('#doneRail');
  if (!rail) return;
  const k0 = dayKey(NOW());
  const days = [];
  for (let i = 6; i >= 0; i--) { const ms = atLocal(-i, 12, 0); days.push({ k: dayKey(ms), ms, n: 0 }); }
  const byKey = new Map(days.map((d) => [d.k, d]));
  const rows = [...todayRows(), ...S.done.filter((d) => dayKey(Date.parse(d.at)) !== k0 && NOW() - Date.parse(d.at) < 8 * DAY).map(autoRow)];
  for (const x of dedupe(rows, (x) => x.type + x.text + dayKey(x.at))) { const d = byKey.get(dayKey(x.at)); if (d) d.n++; }
  const max = Math.max(1, ...days.map((d) => d.n));
  const total = days.reduce((s, d) => s + d.n, 0);
  const pick = (d) => {
    if (d.k === k0) S.doneRange = 'today'; else { S.doneRange = '7d'; S.doneOpen.add(d.k); }
    renderDone();
    const target = d.k === k0 ? $('#view-done') : $(`#doneBody [data-key="day-${CSS.escape(d.k)}"]`);
    later(() => { target?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); if (d.k !== k0) $('.day__h', target)?.focus({ preventScroll: true }); }, 40);
  };
  const week = railPanel('weekH', 'Last 7 days', total || null,
    h('ul', { class: 'spark' }, days.map((d) => {
      const today = d.k === k0;
      const name = today ? 'Today' : dayLabel(d.ms);
      return h('li', { 'data-key': 'w-' + d.k }, h('button', { type: 'button', class: 'spark__b' + (today ? ' is-today' : '') + (S.doneRange === 'today' && today ? ' is-on' : ''),
        'aria-label': `${name}: ${d.n ? plural(d.n, 'thing') + ' finished' : 'nothing finished'}`, onclick: () => pick(d) },
        h('span', { class: 'spark__n', 'aria-hidden': 'true' }, String(d.n)),
        h('span', { class: 'spark__col', 'aria-hidden': 'true' }, h('span', { class: 'spark__bar', style: `height:${d.n ? Math.max(8, Math.round((d.n / max) * 100)) : 0}%` })),
        h('span', { class: 'spark__d', 'aria-hidden': 'true' }, today ? 'Today' : fWeek.format(d.ms))));
    })),
    h('p', { class: 'spark__cap' }, 'Merged PRs, finished jobs and your decisions, per day. Pick a day to see it.'));
  const asks = hardAsks().length;
  const calls = S.backlog.filter((it) => groupOf(it) === 'call').length;
  const late = S.backlog.filter((it) => groupOf(it) === 'late').length;
  const toBl = (g) => () => { setView('backlog'); later(() => jumpToGroup(g), 40); };
  const open = [
    [asks, plural(asks, 'question') + ' in Now', () => setView('now'), 'decide', 'call'],
    [calls, plural(calls, 'backlog call') + ' waiting on you', toBl('call'), 'inbox', 'call'],
    [late, plural(late, 'start request') + ' not picked up', toBl('late'), 'send', 'late'],
  ].filter(([n]) => n);
  const still = railPanel('stillH', 'Still needs you', null, open.length
    ? h('ul', { class: 'jump' }, open.map(([n, t, go, icon, tone], i) => h('li', { 'data-key': 's-' + i }, h('button', { type: 'button', class: 'jump__a jump--' + tone, onclick: go }, h('span', { class: 'jump__ico' }, ico(icon, 'ico--sm')), h('span', { class: 'jump__t' }, t), ico('chev', 'ico--sm jump__chev')))))
    : h('p', { class: 'panel__empty' }, 'Nothing is waiting on you.'));
  keepFocus(rail, () => rail.replaceChildren(week, still), () => $('#doneSearch'));
}
const has = (q, ...parts) => !q || parts.join(' ').toLowerCase().includes(q);
function sectionH(id, t, n, d) {
  return h('div', { class: 'group__h', id: 'd-' + id, 'data-key': 'h-' + id }, h('h2', { class: 'group__t' }, t), n != null ? h('span', { class: 'count' }, n) : null, d ? h('span', { class: 'group__d' }, d) : null);
}
function doneToday(q) {
  const allMerged = mergedToday(), allFin = finishedToday(), allDec = todaysDecisions();
  if (!q && !allMerged.length && !allFin.length && !allDec.length) {
    const y = S.done.filter((d) => dayKey(Date.parse(d.at)) === dayKey(NOW() - DAY));
    const ym = y.filter((d) => d.source === 'github').length, yj = y.filter((d) => d.source === 'report' || d.source === 'backlog').length;
    return [h('div', { class: 'panel clear' }, h('div', { class: 'clear__mark' }, ico('clock')), h('h2', { class: 'clear__t' }, 'Nothing finished yet today'),
      h('p', { class: 'clear__s' }, y.length ? [`Yesterday: ${plural(ym, 'PR')} merged and ${plural(yj, 'job')} finished. `, h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { S.doneRange = 'yesterday'; renderDone(); } }, 'See yesterday')] : 'Merged PRs, finished jobs and your decisions show here as they happen.'))];
  }
  const merged = allMerged.filter((m) => has(q, m.repo, m.n, m.title, m.ticket));
  const decisions = allDec.filter((d) => has(q, d.title, d.said, d.outcome));
  const fin = allFin.filter((f) => has(q, f.text, f.who, ...f.refs.map((r) => r.label)));
  const out = [];
  if (!q) out.push(h('p', { class: 'done__summary' }, 'Today: ', h('b', null, plural(allMerged.length, 'PR') + ' merged'), ', ', h('b', null, plural(allFin.length, 'job') + ' finished'), ' and ', h('b', null, plural(allDec.length, 'decision')), ' from you.'));
  if (merged.length) out.push(h('section', { class: 'group' }, sectionH('merged', 'Merged', merged.length), h('ul', { class: 'prs' }, merged.map(mergedCard))));
  if (decisions.length) out.push(h('section', { class: 'group' }, sectionH('decisions', 'Decisions you made', decisions.length), h('ul', { class: 'log panel' }, decisions.map(decisionRow))));
  if (fin.length) out.push(h('section', { class: 'group' }, sectionH('finished', 'Finished work', fin.length, 'What workers reported, in plain words'), h('ul', { class: 'log panel' }, fin.map(finRow))));
  if (!out.length || (q && !merged.length && !decisions.length && !fin.length)) out.push(noMatch(q));
  if (!q) {
    const raw = S.done.filter((d) => d.source === 'report' && isToday(d.at));
    const det = h('details', { class: 'rawlog' }, h('summary', null, `Full worker log for today (${raw.length} entries, as workers wrote them)`));
    det.addEventListener('toggle', () => { if (det.open && det.children.length === 1) det.append(h('ul', { class: 'log' }, raw.map((d) => h('li', { class: 'log__item log__item--raw' }, h('span', { class: 'log__time' }, time(Date.parse(d.at))), h('div', null, h('div', { class: 'log__t' }, inline(d.title)), h('div', { class: 'log__meta' }, d.who ? h('span', { class: 'worker' }, d.who) : null)))))); });
    if (raw.length) out.push(det);
  }
  return out;
}
function mergedCard(m) {
  return h('li', { class: 'prc', 'data-key': 'm-' + m.repo + m.n },
    h('div', { class: 'prc__top' }, ico('merge'), h('a', { class: 'prc__link', href: m.url, target: '_blank', rel: 'noopener' }, `${m.repo} ${m.n}`, ico('ext', 'ext')), h('span', { class: 'prc__when', title: 'Merged ' + when(Date.parse(m.at)) }, time(Date.parse(m.at)))),
    h('p', { class: 'prc__t' }, m.title),
    m.ticket ? h('div', { class: 'prc__after' }, refChip({ kind: 'ticket', label: m.ticket, url: ticketUrl(m.ticket) })) : null);
}
function finRow(f) {
  return h('li', { class: 'log__item', 'data-key': 'f-' + f.at + f.who },
    h('span', { class: 'log__time' }, f.dayOnly ? noTime() : time(Date.parse(f.at))),
    h('div', null, h('div', { class: 'log__t' }, inline(f.text, { sha: 'drop' })), moreEl(f), h('div', { class: 'log__meta' }, f.who ? h('span', { class: 'worker' }, f.who === 'firstmate' ? 'Firstmate' : f.who === 'backlog' ? 'Backlog' : f.who) : null, f.refs.map(refChip))));
}
function decisionRow(d) {
  const links = d.links || [];
  const meta = links.length ? h('div', { class: 'log__meta' }, links.slice(0, 4).map(linkChip)) : null;
  if (links.length > 4) {
    const more = h('button', { type: 'button', class: 'btn btn--sm btn--quiet', 'aria-label': `Show ${links.length - 4} more links` }, `+${links.length - 4} more`);
    more.onclick = () => { const extra = links.slice(4).map(linkChip); more.replaceWith(...extra); extra[0].focus(); };
    meta.append(more);
  }
  return h('li', { class: 'log__item' + (d.fresh ? ' is-fresh' : ''), 'data-key': 'd-' + d.id + d.at },
    h('span', { class: 'log__time' }, time(d.at)),
    h('div', null,
      h('div', { class: 'log__t' }, d.title),
      h('div', { class: 'log__out' }, d.said, d.outcome ? [h('span', { class: 'log__arrow', 'aria-hidden': 'true' }, '→'), inline(d.outcome, { sha: 'drop' })] : null),
      meta));
}
function noMatch(q) { return h('div', { class: 'panel clear' }, h('h2', { class: 'clear__t' }, q ? `Nothing matches “${q}”` : 'Nothing here'), q ? h('p', { class: 'clear__s' }, h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { $('#doneSearch').value = ''; renderDone(); $('#doneSearch').focus(); } }, 'Clear the search')) : null); }
function autoRow(d) {
  const at = Date.parse(d.at);
  if (d.source === 'github') {
    const p = prFrom(d);
    return { at, type: 'merged', text: p.title, refs: [{ kind: 'pr', label: `${p.repo} ${p.n}`, url: d.url }, p.ticket ? { kind: 'ticket', label: p.ticket, url: ticketUrl(p.ticket) } : null].filter(Boolean) };
  }
  if (d.source === 'ask') {
    const a = d.answer;
    return { at, type: a ? 'decision' : 'work', who: a ? null : 'firstmate', text: voice(d.title.replace(/^Q\d+\s+/, '')), out: a ? `${saidOf(a)}${d.detail ? ' → ' + d.detail : ''}` : d.detail, refs: (d.links || []).slice(0, 3).map(refFrom) };
  }
  if (d.source === 'backlog') return { at, type: 'work', text: 'Backlog item finished: ' + voice(d.headline || d.title), who: 'backlog', refs: workRefs(d), dayOnly: true };
  return { at, type: 'work', ...reportText(d), who: d.who, refs: workRefs(d) };
}
// Today inside a range reuses the Today rows, so one event reads the same everywhere and the counts agree.
function todayRows() {
  return [
    ...mergedToday().map((m) => ({ at: Date.parse(m.at), type: 'merged', text: m.title, refs: [{ kind: 'pr', label: `${m.repo} ${m.n}`, url: m.url }, m.ticket ? { kind: 'ticket', label: m.ticket, url: ticketUrl(m.ticket) } : null].filter(Boolean) })),
    ...todaysDecisions().map((d) => ({ at: d.at, type: 'decision', text: d.title, out: `${d.said}${d.outcome ? ' → ' + d.outcome : ''}`, refs: (d.links || []).slice(0, 3).map((l) => refFrom(l)) })),
    ...finishedToday().map((f) => ({ at: Date.parse(f.at), type: 'work', text: f.text, more: f.more, who: f.who, refs: f.refs, plain: true, dayOnly: f.dayOnly })),
  ].sort((a, b) => b.at - a.at);
}
function doneRange(r, q) {
  const k0 = dayKey(NOW());
  const lo = r === 'yesterday' ? null : NOW() - (r === '7d' ? 7 : 30) * DAY;
  const older = S.done.filter((d) => {
    const at = Date.parse(d.at);
    if (dayKey(at) === k0) return false;
    if (r === 'yesterday') return dayKey(at) === dayKey(NOW() - DAY);
    return at >= lo && at <= NOW();
  }).map(autoRow);
  const rows = [...(r === 'yesterday' ? [] : todayRows()), ...older].filter((x) => has(q, x.text, x.who, x.out, ...x.refs.map((r2) => r2.label)));
  const days = new Map();
  for (const x of dedupe(rows, (x) => x.type + x.text + dayKey(x.at))) { const k = dayKey(x.at); if (!days.has(k)) days.set(k, []); days.get(k).push(x); }
  const count = (list) => { const m = list.filter((x) => x.type === 'merged').length, dd = list.filter((x) => x.type === 'decision').length; return [m ? `${m} merged` : null, list.length - m - dd ? plural(list.length - m - dd, 'job') + ' finished' : null, dd ? plural(dd, 'decision') : null].filter(Boolean).join(' · '); };
  const out = [];
  if (!q) out.push(h('p', { class: 'done__summary' }, r === 'yesterday' ? 'Yesterday: ' : `Last ${r === '7d' ? '7' : '30'} days: `, h('b', null, count(rows) || 'nothing'), '. ',
    h('span', { class: 'done__note' }, 'Older worker notes are tidied automatically: links made clickable, internal codes and hashes removed.')));
  if (!rows.length) { out.push(noMatch(q)); return out; }
  for (const [k, list] of days) {
    const open = S.doneOpen.has(k) || r === 'yesterday' || k === k0 || !!q;
    const ul = h('ul', { class: 'log', hidden: !open });
    const fill = () => { if (!ul.children.length) ul.append(...list.map(rangeRow)); };
    if (open) fill();
    const btn = h('button', { type: 'button', class: 'day__h', 'aria-expanded': String(open) }, ico('chev', 'ico--sm chev'), h('span', { class: 'day__t' }, k === k0 ? 'Today' : k === dayKey(NOW() - DAY) ? 'Yesterday' : dayLabel(list[0].at)),
      h('span', { class: 'day__c' }, count(list)), h('span', { class: 'grow' }));
    btn.onclick = () => { const o = btn.getAttribute('aria-expanded') !== 'true'; btn.setAttribute('aria-expanded', String(o)); o ? S.doneOpen.add(k) : S.doneOpen.delete(k); if (o) fill(); fold(ul, o); };
    out.push(h('section', { class: 'day', 'data-key': 'day-' + k }, btn, ul));
  }
  return out;
}
function rangeRow(x) {
  const lead = x.type === 'merged' ? [h('span', { class: 'worker worker--merged' }, ico('merge', 'ico--sm'), 'Merged'), ' '] : x.type === 'decision' ? [h('span', { class: 'worker worker--call' }, ico('decide', 'ico--sm'), 'Your call'), ' '] : null;
  const opts = { sha: 'drop' };
  return h('li', { class: 'log__item', 'data-key': 'r-' + x.at + x.type },
    h('span', { class: 'log__time' }, x.dayOnly ? noTime() : time(x.at)),
    h('div', null, h('div', { class: 'log__t' }, lead, inline(x.text, opts)), moreEl(x), x.out ? h('div', { class: 'log__out' }, h('span', { class: 'log__arrow', 'aria-hidden': 'true' }, '→'), inline(voice(x.out), opts)) : null,
      (x.who || x.refs.length) ? h('div', { class: 'log__meta' }, x.who ? h('span', { class: 'worker' }, x.who === 'firstmate' ? 'Firstmate' : x.who === 'backlog' ? 'Backlog' : x.who) : null, x.refs.map(refChip)) : null));
}

/* ================= arrivals, offline ================= */
function arrive(a, { quiet = false, back = false } = {}) {
  addAsk(a);
  if (!a.soft) S.session.push(a.id);
  S.newIds.add(a.id);
  renderHeader();
  if (S.mode === 'all') { const c = card(a); $('#clearCard')?.remove(); const sd = $('#softdiv'); sd ? sd.before(c) : $('#stage').append(c); }
  else if (!S.curId) { S.curId = a.id; swapStage(1, { focus: false }); }
  else { renderNowHead(); renderQueue(); const row = $(`.qrow[data-id="${a.id}"]`); if (row && !reduced()) row.animate([{ boxShadow: '0 0 0 2px var(--accent-line)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 1400 }); }
  if (quiet) return;
  // Questions that land close together share one toast instead of stacking.
  const run = !back && S.arrivals && NOW() - S.arrivals.at < 8000 ? S.arrivals.n + 1 : 1;
  if (!back) S.arrivals = { n: run, at: NOW() };
  const msg = back ? `Back from snooze: ${a.title}` : run > 1 ? `${run} new questions` : `New question: ${a.title}`;
  const first = run > 1 ? hardAsks().find((x) => S.newIds.has(x.id)) || a : a;
  toast(msg, S.view !== 'now' ? { label: 'Show', fn: () => { setView('now'); goTo(first.id); } } : null, { key: back ? 'back-' + a.id : 'arrive' });
}
function setOffline(off) {
  if (off) { S.offline = true; S.offlineSince = NOW(); renderHeader(); renderBanner(); announce('Lost touch with Firstmate’s server. Answers will be kept on this page.'); return; }
  S.offline = false; S.reconnecting = false;
  $('#live').classList.add('is-pulse'); later(() => $('#live').classList.remove('is-pulse'), 2000);
  const n = flushHeld();
  renderHeader(); renderBanner();
  toast(n ? `Back online. ${plural(n, 'kept answer')} sent to Firstmate.` : 'Back online.');
}

/* ================= live hold: nothing moves under the captain's pointer ================= */
// While the captain works in a pane, a live update that would add, take away or reorder its cards waits.
// Text and counts keep updating. Only the latest snapshot counts, and it is applied once: when the
// pointer and focus leave, the pane's "N new" pill is pressed, or after 30 s with no pointer movement
// or key press in the pane.
function liveHold(pane, { busy = () => false, onRelease }) {
  let inside = false, idle = 0, lapsed = false, passUntil = 0;
  const on = () => !lapsed && NOW() > passUntil && (inside || pane.contains(document.activeElement) || busy());
  const check = () => { if (!on()) onRelease(); };
  const poke = () => { lapsed = false; clearTimeout(idle); idle = setTimeout(() => { lapsed = true; onRelease(); }, 30000); };
  pane.addEventListener('pointerenter', () => { inside = true; poke(); });
  pane.addEventListener('pointerleave', () => { inside = false; check(); });
  pane.addEventListener('pointermove', poke, { passive: true });
  pane.addEventListener('keydown', poke);
  pane.addEventListener('focusin', poke);
  pane.addEventListener('focusout', () => setTimeout(check, 0));
  return {
    on, check,
    release: () => { lapsed = true; onRelease(); },
    // The captain's own action is about to change the list: let the next live updates through.
    pass: (ms = 15000) => { passUntil = NOW() + ms; },
  };
}
// An answered card's box keeps its exact height until the pointer leaves the pane or the next action.
const Box = { on: false, at: 0, after: [], gap: null };
// What sits under the stage stays where it was: the stage grows by whatever the lines around it lost.
const soAt = () => { const so = $('#soSec'); return so && !so.hidden ? so.getBoundingClientRect().top + $('#moveBody').scrollTop + scrollY : null; };
function keepBox() {
  const stage = $('#stage'), at = soAt();
  if (!Box.on || Box.gap == null || at == null) return;
  const dy = Box.gap - at;
  if (Math.abs(dy) > 0.5) stage.style.minHeight = Math.max(0, stage.getBoundingClientRect().height + dy) + 'px';
}
function holdAnswered(a, it, next) {
  const stage = $('#stage'), old = stage.firstElementChild;
  const h0 = old ? old.getBoundingClientRect().height : 0;
  stage.style.minHeight = stage.getBoundingClientRect().height + 'px';
  Box.on = true; Box.at = NOW();
  Box.gap = soAt();
  if (next) { swapStage(1); return; }
  const rc = answerReceipt(a, it, 'answer', {});
  rc.classList.add('receipt--held');
  // The swap reads data-id as "this question's card is showing", which would leave the receipt up after Undo.
  rc.removeAttribute('data-id');
  rc.style.height = h0 + 'px';
  stage.replaceChildren(rc);
  setInert(false);
  renderNowHead(); renderQueue(); keepBox();
  rc.focus({ preventScroll: true });
}
function releaseBox() {
  if (!Box.on) return;
  Box.on = false;
  const stage = $('#stage');
  const h0 = stage.offsetHeight;
  stage.style.minHeight = '';
  const after = Box.after.splice(0);
  if (S.mode === 'all') $$('.receipt--held', stage).forEach((r) => { r.classList.remove('receipt--held'); r.style.height = ''; });
  if (S.mode === 'focus' && $('.receipt--held', stage)) swapStage(1, { fresh: true, focus: stage.contains(document.activeElement) });
  else {
    const h1 = stage.offsetHeight;
    if (!reduced() && Math.abs(h1 - h0) > 1) {
      stage.style.overflow = 'clip';
      stage.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 240, easing: EASE }).finished.catch(() => {}).then(() => { stage.style.overflow = ''; });
    }
  }
  after.forEach((fn) => fn());
  moveHold.check();
}
function releaseMove() {
  releaseBox();
  if (!S.moveNew) return;
  S.moveNew = 0;
  renderMoveNew();
  sync(S.snap);
}
function renderMoveNew() {
  const b = $('#moveNew');
  b.hidden = !S.moveNew;
  b.textContent = S.moveNew ? `${S.moveNew} new` : '';
}
let moveHold = null, prHold = null;
function initHolds() {
  const pane = $('#paneMove');
  moveHold = liveHold(pane, { busy: () => Box.on, onRelease: releaseMove });
  pane.addEventListener('pointerleave', releaseBox);
  // Releasing moves cards and makes the stage inert, so it waits until the click or key has reached its
  // target. The receipt's own Undo is not a next action.
  const next = (e) => { if (Box.on && !e.target.closest('.receipt')) setTimeout(() => { if (NOW() - Box.at > 300) releaseBox(); }); };
  pane.addEventListener('click', next);
  pane.addEventListener('keydown', next);
  $('#moveNew').onclick = () => { moveHold.release(); $('#stage .q__title, #clearTitle')?.focus({ preventScroll: true }); };
  prHold = liveHold($('#panePrs'), { busy: () => !!BR.pc, onRelease: () => { if (BR.prHeld) { BR.prHeld = false; renderPrs(); } } });
}

/* ================= tick ================= */
setInterval(() => {
  for (const it of S.tray) {
    if (it.stage === 'grace' && NOW() >= it.graceEnd) {
      deliver(it);
      renderTray();
      const rc = $(`.receipt[data-k="${it.key}"]`);
      if (rc) { const w = $('.receipt__wait', rc); if (w) w.textContent = 'Sending'; $('.btn', rc)?.remove(); }
    } else if (it.stage === 'grace') {
      const left = Math.max(0, it.graceEnd - NOW());
      $$(`[data-grace="${it.key}"]`).forEach((e) => { e.textContent = `Sending in ${Math.ceil(left / 1000)}s`; });
    }
  }
  renderDock();
}, 200);
setInterval(() => {
  $$('[data-ago]').forEach((e) => { e.textContent = ago(Number(e.dataset.ago)); });
  $$('[data-dur]').forEach((e) => { e.textContent = dur(NOW() - Number(e.dataset.dur)); });
  $$('[data-checked]').forEach((e) => { const d = dur(NOW() - Number(e.dataset.checked)); e.textContent = d === 'just now' ? 'Checked just now' : `Checked ${d} ago`; e.closest('.q__check')?.classList.toggle('is-old', NOW() - Number(e.dataset.checked) > HOUR); });
  if (S.loaded) { syncLate(); renderHeader(); renderBridge(); }
  if (document.visibilityState === 'visible') store.set('seen', NOW());
}, 20000);

/* ================= small utilities ================= */
function announce(msg) { const sr = $('#sr'); sr.textContent = ''; later(() => { sr.textContent = msg; }, 30); }
// Toasts are not a live region (#sr is the one voice), never outlive the action they offer, and sit clear of the answer buttons.
function toast(msg, action, { tone = 'ok', sticky = false, silent = false, key = '', ms = 0 } = {}) {
  if (action && action.tone) { tone = action.tone; sticky = !!action.sticky; silent = !!action.silent; key = action.key || ''; }
  if (action && action.ms) ms = action.ms;
  if (key) dropToast(key);
  const t = h('div', { class: 'toast toast--' + tone }, ico(tone === 'warn' ? 'alert' : 'check-c'), h('span', { class: 'toast__t' }, msg),
    action ? h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { dismiss(); action.fn(); } }, action.label) : null,
    h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Dismiss', onclick: () => dismiss(true) }, ico('x', 'ico--sm')));
  const box = $('#toasts');
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  if (!silent) announce(typeof msg === 'string' ? msg : msg.textContent);
  if (!reduced()) t.animate([{ opacity: 0, transform: 'translateY(8px) scale(0.98)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: EASE });
  let gone = false, from = null;
  t.addEventListener('focusin', (e) => { if (!from) from = e.relatedTarget; clearTimeout(timer); });
  const dismiss = (refocus) => {
    if (gone) return; gone = true;
    const had = t.contains(document.activeElement);
    (reduced() ? Promise.resolve() : t.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(6px)' }], { duration: 160, easing: EASE_IN, fill: 'forwards' }).finished).then(() => t.remove());
    if (had && refocus !== false) (from && document.contains(from) ? from : $('#stage .q__title, #clearTitle') || $('#tab-' + S.view))?.focus({ preventScroll: true });
  };
  const timer = sticky ? null : setTimeout(() => dismiss(), ms || (action ? 8000 : 4200));
  t.addEventListener('pointerenter', () => clearTimeout(timer));
  if (key) { t.dataset.key = key; t._dismiss = dismiss; }
}
function dropToast(key) { for (const t of document.querySelectorAll('#toasts .toast')) if (t.dataset.key === key && t._dismiss) t._dismiss(false); }
function copy(text) { try { navigator.clipboard?.writeText(text).catch(() => {}); } catch { /* no clipboard */ } }
async function openFile(p) {
  const name = p.split('/').pop();
  let res = null;
  try { res = await post('/api/open', { path: p }); } catch { res = null; }
  if (res && res.ok) toast(`Opening ${name}.`);
  else toast(res ? `Couldn’t open ${name}: ${noFlags(String(res.body.error || res.status))}` :'Firstmate’s server isn’t answering.', { tone: 'warn' });
}
// A start request firstmate has not picked up turns late without a server change.
function syncLate() {
  let moved = false;
  for (const it of S.backlog) if (it.work && it.work.stage === 'sent' && NOW() - it.work.sentAt > LATE_MS) { it.work.stage = 'late'; moved = true; }
  if (moved) renderBacklog();
}
let favN = -1;
function favicon(n) {
  if (n === favN) return;
  favN = n;
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const x = c.getContext('2d');
  if (!x) return;
  x.fillStyle = n ? '#e0a030' : '#5b6bd6'; x.beginPath(); x.arc(16, 16, 15, 0, Math.PI * 2); x.fill();
  x.fillStyle = '#fff'; x.font = 'bold 18px system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(n ? (n > 9 ? '9+' : String(n)) : '✓', 16, 17);
  $('#favicon').href = c.toDataURL('image/png');
}

/* ================= views, keyboard ================= */
function setView(v, { silent = false } = {}) {
  const left = S.view;
  S.view = v;
  for (const id of ['now', 'backlog', 'done']) {
    const tab = $('#tab-' + id), panel = $('#view-' + id);
    const on = id === v;
    tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
    if (on && panel.hidden) { panel.hidden = false; if (!silent && !reduced()) panel.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: EASE }); }
    if (!on) panel.hidden = true;
  }
  if (left === 'backlog' && v !== 'backlog' && S.blReceipts.length) { S.blReceipts = []; renderBacklog(); }
  if (!silent) scrollTo({ top: 0, behavior: 'instant' });
  hashSet('v', v);
  renderDock();
}
$$('.nav__tab').forEach((t) => {
  t.onclick = () => setView(t.dataset.view);
  t.onkeydown = (e) => {
    const tabs = $$('.nav__tab'); const i = tabs.indexOf(t);
    const j = e.key === 'ArrowRight' ? (i + 1) % 3 : e.key === 'ArrowLeft' ? (i + 2) % 3 : e.key === 'Home' ? 0 : e.key === 'End' ? 2 : null;
    if (j != null) { e.preventDefault(); tabs[j].focus(); setView(tabs[j].dataset.view); }
  };
});
$$('.seg [data-mode]').forEach((b) => { b.onclick = () => { if (S.mode === b.dataset.mode) return; S.mode = b.dataset.mode; if (S.mode === 'focus' && !cur()) S.curId = hardAsks()[0]?.id || null; renderNow(); hashSet('mode', S.mode); }; });
$$('#doneRange button').forEach((b) => { b.onclick = () => { S.doneRange = b.dataset.range; renderDone(); }; });
$('#doneSearch').oninput = () => renderDone();
$('#blSearch').oninput = (e) => { S.blQuery = e.target.value; renderBacklog(); };
$('#helpBtn').onclick = () => openHelp();
$('#helpClose').onclick = () => $('#help').close();
let helpOpener = null;
function openHelp() { helpOpener = document.activeElement; $('#help').showModal(); }
$('#help').addEventListener('close', () => helpOpener?.focus?.());
$('#themeBtn').onclick = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; setTheme(t); store.set('theme', t); };
$('#skip').onclick = (e) => {
  e.preventDefault(); setView('now');
  const c = S.mode === 'focus' ? cardFor(S.curId) : $('#stage .q[data-id]');
  (c && ($('.opt[tabindex="0"]', c) || $('textarea', c)) || $('#clearTitle'))?.focus();
};
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  const b = $('#themeBtn');
  b.replaceChildren(ico(t === 'light' ? 'moon' : 'sun'));
  b.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
}

let gPending = 0;
document.addEventListener('keydown', (e) => {
  const tgt = e.target;
  const typing = tgt.matches?.('input, textarea, select, [contenteditable]');
  if (e.key === 'Escape' && tgt.matches?.('.q textarea')) { e.preventDefault(); $('.q__title', tgt.closest('.q'))?.focus(); return; }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && S.view === 'now' && !tgt.closest?.('.startbox')) {
    e.preventDefault();
    if (S.settling) return;
    const q = tgt.closest?.('.q[data-id]') || (S.mode === 'focus' ? cardFor(S.curId) : null);
    if (q) submit(q.dataset.id, 'answer');
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey || $('#help').open || popState) return;
  if (gPending && Date.now() - gPending < 1200) {
    gPending = 0;
    const map = { n: 'now', b: 'backlog', d: 'done' };
    if (map[e.key]) { e.preventDefault(); setView(map[e.key]); $('#tab-' + map[e.key]).focus(); }
    return;
  }
  if (e.key === 'g') { gPending = Date.now(); return; }
  if (e.key === '?') { e.preventDefault(); openHelp(); return; }
  if (e.key === '/' && S.view !== 'now') { e.preventDefault(); $(S.view === 'backlog' ? '#blSearch' : '#doneSearch').focus(); return; }
  if (e.key === 'u') { e.preventDefault(); undo(); return; }
  if (S.view !== 'now') return;
  if (e.key === ']' || e.key === 'j') { e.preventDefault(); step(1); return; }
  if (e.key === '[' || e.key === 'k') { e.preventDefault(); step(-1); return; }
  if (S.settling) { if (/^[1-9ns]$/.test(e.key)) e.preventDefault(); return; }
  const q = tgt.closest?.('.q[data-id]') || (S.mode === 'focus' ? cardFor(S.curId) : $('#stage .q[data-id]'));
  if (!q) return;
  const a = S.asks.find((x) => x.id === q.dataset.id);
  if (!a) return;
  if (/^[1-9]$/.test(e.key) && a.options[Number(e.key) - 1]) { e.preventDefault(); const lbl = a.options[Number(e.key) - 1].label; pick(a.id, lbl, { fromKey: true }); $(`.opt[data-label="${CSS.escape(lbl)}"]`, q)?.focus({ preventScroll: true }); return; }
  if (e.key === 'n') { e.preventDefault(); $('.answer', q)?.classList.add('note-open'); $('textarea', q)?.focus(); return; }
  if (e.key === 's') { e.preventDefault(); openSnooze(a.id, $('.snzbtn', q), { fromKey: true }); }
});

function hashSet(k, v) { const p = new URLSearchParams(location.hash.slice(1)); p.set(k, v); history.replaceState(null, '', '#' + p.toString()); }
// Back after a break: one strip, every line a link. Away means no visible page for AWAY_MS.
const AWAY_MS = 30 * MIN;
function checkAway(first) {
  const seen = store.get('seen', 0);
  store.set('seen', NOW());
  if (!S.loaded || !seen || NOW() - seen < AWAY_MS) return;
  if (!first) S.asks.filter((a) => a.created > seen).forEach((a) => S.newIds.add(a.id));
  S.away = true;
  S.awaySince = seen;
  S.halfway = S.asks.find((a) => { const d = S.drafts[a.id]; return d && (d.choice || (d.note || '').trim()); })?.id || null;
  renderAway();
  $('#awayWrap').hidden = false;
  if (!first) { renderNowHead(); renderQueue(); }
}
function renderAway() {
  const box = $('#away');
  const close = h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Dismiss the welcome-back summary' }, ico('x', 'ico--sm'));
  close.onclick = () => {
    const w = $('#awayWrap');
    S.away = false;
    ($('#stage .q__title, #clearTitle') || $('#tab-now'))?.focus({ preventScroll: true });
    collapse(box).then(() => { w.hidden = true; w.append(box); box.removeAttribute('style'); box.getAnimations?.().forEach((x) => x.cancel()); });
  };
  const since = S.awaySince;
  const fresh = S.asks.filter((a) => S.newIds.has(a.id));
  const half = S.halfway && S.asks.find((a) => a.id === S.halfway);
  const merged = S.done.filter((d) => d.source === 'github' && Date.parse(d.at) > since).map(prFrom);
  const jobs = S.done.filter((d) => (d.source === 'report' || d.source === 'backlog') && Date.parse(d.at) > since).length;
  const answered = S.tray.filter((t) => t.stage === 'done' && t.at > since - DAY).length;
  const go = (id) => () => { setView('now'); goTo(id); };
  const toDone = () => { S.doneRange = 'today'; setView('done'); renderDone(); };
  const lines = [
    half ? h('li', null, h('button', { type: 'button', class: 'linkbtn', onclick: go(half.id) }, 'Back to your draft'), ': ', half.title.length > 60 ? half.title.slice(0, 58) + '…' : half.title) : null,
    fresh.length ? h('li', null, h('button', { type: 'button', class: 'linkbtn', onclick: go(fresh[0].id) }, plural(fresh.length, 'new question')), ' (marked New)') : null,
    ...merged.slice(0, 3).map((m) => h('li', null, h('a', { class: 'inline-ref', href: m.url, target: '_blank', rel: 'noopener' }, `${m.repo} ${m.n}`), ' merged')),
    merged.length > 3 ? h('li', null, h('button', { type: 'button', class: 'linkbtn', onclick: toDone }, `${merged.length - 3} more merged`)) : null,
    jobs ? h('li', null, h('button', { type: 'button', class: 'linkbtn', onclick: toDone }, plural(jobs, 'job') + ' finished')) : null,
    answered ? h('li', null, `Firstmate finished ${plural(answered, 'of your answers', 'of your answers')}`) : null,
  ].filter(Boolean);
  box.replaceChildren(ico('wave', 'away__ico'), h('div', { class: 'away__body' },
    h('div', { class: 'away__t' }, `Welcome back. You were away ${dur(NOW() - since)}.`),
    lines.length ? h('ul', null, lines) : h('ul', null, h('li', null, 'Nothing changed while you were away.'))), close);
}
// /#Q12 (the alert links) opens that question.
function deepLink() {
  const m = location.hash.match(/^#(Q\d+)$/);
  if (!m) return;
  setView('now', { silent: true });
  const so = S.recs.get(m[1]);
  if (so && FmOrder.isQueued(so)) {
    setFold('sec:signoff', true); setSoOpen(so.id, true); renderSignoff();
    const card = document.getElementById(so.id);
    if (card) card.scrollIntoView({ block: 'start' }); else toast(`${so.id} isn’t in your queue now.`);
  } else if (S.asks.some((a) => a.id === m[1])) goTo(m[1]);
  else if (S.snoozed.some((x) => x.ask.id === m[1])) toast(`${m[1]} is snoozed.`, { label: 'Bring it back', fn: () => unsnooze(m[1]) });
  else toast(`${m[1]} doesn’t need you any more.`);
}
addEventListener('hashchange', () => { if (/^#Q\d+$/.test(location.hash) && S.loaded) deepLink(); });

/* ================= sign-offs: finished work waiting on your go-ahead ================= */
// The server owns the words on every button (the record's options) and the order
// (summary.signoff via order.cjs); this block only lays them out.
const SUBJ = {
  pr: { tag: 'Draft PR', icon: 'pr', cls: 'kind--so' },
  prready: { tag: 'Pull request', icon: 'pr', cls: 'kind--so' },
  plan: { tag: 'Plan', icon: 'file', cls: 'kind--plan' },
  design: { tag: 'Design', icon: 'design', cls: 'kind--design' },
  branch: { tag: 'Local branch', icon: 'branch', cls: 'kind--branch' },
  other: { tag: 'Sign-off', icon: 'check-c', cls: 'kind--branch' },
};
const REVIEW = { tag: 'Review', icon: 'user', cls: 'kind--review' };
const isReview = (r) => r.kind === 'review';
const subj = (r) => (isReview(r) ? REVIEW : SUBJ[r.subject] || SUBJ.other);
const SO = { open: new Set(), text: {}, notes: new Set(), menus: new Set(), compose: null, confirm: null, receipts: {}, focus: null, chain: null, busy: new Set(), sending: new Map() };
const SENDING = 'Sending to Firstmate…';
const spinner = () => h('span', { class: 'spin', 'aria-hidden': 'true' });
// Whether this press is the one in flight on its card: {verb, item} must match.
const soSendingAs = (r, verb, item = null) => { const s = SO.sending.get(r.id); return !!s && s.verb === verb && (s.item || null) === (item || null); };
const foldOf = (k, def = true) => { const v = store.get('fold', {})[k]; return v === undefined ? def : v; };
// The one-screen Now view at 1280 px and up, where sign-offs start as one-line rows.
const bridgeOn = () => document.documentElement.dataset.bridge === 'true';
// There a card opened is open for this page visit only, so a later visit starts with every row on screen.
const soOpen = (id) => (bridgeOn() ? SO.open.has(id) : foldOf('card:' + id));
function setSoOpen(id, on) {
  if (!bridgeOn()) { setFold('card:' + id, on); return; }
  if (on) SO.open.add(id); else SO.open.delete(id);
}
function setFold(k, open) { const f = store.get('fold', {}); f[k] = open; store.set('fold', f); }
// Your queue has two groups, one per queued kind; each shows its waiting items, then any just answered here.
const QGROUPS = {
  review: { order: FmOrder.reviewOrder, held: FmOrder.isReviewHeld },
  signoff: { order: FmOrder.signoffOrder, held: FmOrder.isSignoffHeld },
};
const qWaiting = (g) => QGROUPS[g].order([...S.recs.values()]).map((id) => S.recs.get(id));
const qHeld = (g) => [...S.recs.values()].filter(QGROUPS[g].held).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
const qShown = (g) => {
  const open = qWaiting(g);
  const sent = [...S.recs.values()].filter((r) => FmOrder.sectionOf(r) === g && r.status === 'answered' && SO.receipts[r.id] && !open.includes(r));
  return [...open, ...sent];
};
const optOf = (r, verb) => (r.options || []).find((o) => o.verb === verb);
const unanswered = (r) => (r.items || []).filter((i) => !i.answer);
const itemName = (it) => (it.repo && it.number ? `${it.repo} ${it.number}` : it.label);
const subst = (text, n) => String(text || '').replace('{n}', n);
const isStack = (r) => r.subject === 'pr' || (r.items || []).length > 1;

function rvSummary(rs) {
  const urgent = rs.filter((r) => r.urgent).length;
  const oldest = rs.reduce((m, r) => Math.min(m, Date.parse(r.requested_at || r.created_at)), Infinity);
  const days = Math.floor((NOW() - oldest) / DAY);
  return plural(rs.length, 'review') + (urgent ? ` · ${urgent} urgent` : '') + (days >= 1 ? ` · oldest asked ${plural(days, 'day')} ago` : '');
}
function soSummary(rs) {
  const by = {};
  let prs = 0;
  for (const r of rs) {
    if (r.subject === 'pr') prs += unanswered(r).length || (r.items || []).length;
    else by[r.subject || 'other'] = (by[r.subject || 'other'] || 0) + 1;
  }
  const parts = [];
  if (prs) parts.push(plural(prs, 'draft PR'));
  if (by.prready) parts.push(plural(by.prready, 'PR to merge', 'PRs to merge'));
  if (by.plan) parts.push(plural(by.plan, 'plan'));
  if (by.design) parts.push(plural(by.design, 'design'));
  if (by.branch) parts.push(plural(by.branch, 'local branch', 'local branches'));
  if (by.other) parts.push(plural(by.other, 'other item', 'other items'));
  const look = rs.filter(FmOrder.needsLook).length;
  const oldest = rs.reduce((m, r) => Math.min(m, Date.parse(r.created_at)), Infinity);
  const days = Math.floor((NOW() - oldest) / DAY);
  return parts.join(' · ') + (look ? ` · ${look} needs a look` : '') + (days >= 1 ? ` · oldest ${plural(days, 'day')} ago` : '');
}
function soContext(r) {
  const lines = String(r.context || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return {
    sum: lines.filter((l) => !l.startsWith('- ') && !/^Merge order:/i.test(l)).join(' '),
    points: lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2)),
    order: (lines.find((l) => /^Merge order:/i.test(l)) || '').replace(/^Merge order:\s*/i, ''),
  };
}
const ext = () => ico('ext', 'ext');
const sizeOf = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
// An item's title: its link, its served page or image (`view`, from the server), else its file
// opened in the default app.
function itemTitle(it, cls) {
  if (it.url) return h('a', { href: it.url, target: '_blank', rel: 'noopener' }, it.label, ext());
  if (it.view) return h('a', { href: it.view.url, target: '_blank', rel: 'noopener', title: it.view.kind === 'image' ? 'Open full size' : 'Open the live page' }, it.label, ext());
  if (it.path) return h('button', { type: 'button', class: cls, title: it.path, onclick: () => openFile(it.path) }, ico('file', 'ico--xs'), it.label);
  return it.label;
}
function itemThumb(it) {
  const v = it.view;
  if (!v || v.kind !== 'image') return null;
  return h('a', { class: 'thumb', href: v.url, target: '_blank', rel: 'noopener', title: 'Open full size' }, h('img', { src: v.url, alt: it.label, loading: 'lazy', decoding: 'async' }));
}
// The line under an item's title: only what the title does not already say.
function itemSub(it) {
  const same = (t) => !t || String(t).trim().toLowerCase() === String(it.label || '').trim().toLowerCase();
  const out = [];
  if (!same(itemName(it))) out.push(itemName(it));
  if (it.path) {
    const parts = it.path.split('/').filter(Boolean);
    const file = parts.pop() || '';
    if (!same(file) && !same(file.replace(/\.[^.]+$/, ''))) out.push(file);
    const v = it.view;
    if (!v) out.push(`in ${parts.pop() || ''}/`);
    else if (v.kind === 'folder') out.push(`folder of ${plural(v.pages, 'page')}`);
    else out.push(`${v.kind === 'image' ? 'image' : 'live page'} · ${sizeOf(v.bytes)}`);
  } else if (it.branch) {
    if (!same(it.branch)) out.push(it.branch);
  } else if (it.url && !(it.repo && it.number)) {
    const where = urlInfo(it.url).label;
    if (!same(where)) out.push(where);
  }
  return out.join(' · ');
}
function liveFacts(it) {
  const l = it.live;
  if (!l) return [];
  const f = [];
  if (l.checks === 'pass') f.push(['ok', 'checks pass']); else if (l.checks === 'fail') f.push(['bad', 'checks fail']); else if (l.checks) f.push(['', 'no checks']);
  if (l.sync === 'behind') f.push(['warn', 'behind base']);
  if (l.approval === 'approved') f.push(['ok', l.approved_by ? `approved by ${l.approved_by}` : 'approved']);
  if (l.comments) f.push(['info', plural(l.comments, 'new comment')]);
  return f.map(([t, label]) => h('span', { class: 'fact fact--sm' + (t ? ' fact--' + t : '') }, label));
}
async function soPress(id, option, { item = null, note = '' } = {}) {
  const run = async () => {
    const rec = S.recs.get(id);
    if (!rec) return false;
    let res = null;
    try { res = await post('/api/answer', { id, revision: rec.revision, action: 'answer', choice: option.label, item: item || undefined, note }); } catch { res = null; }
    if (res && res.ok) {
      S.recs.set(id, { ...rec, ...res.body.ask });
      if (res.body.warning) toast(res.body.warning, { tone: 'warn', sticky: true });
      return true;
    }
    toast(`Couldn’t send that: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}.`, { tone: 'warn' });
    return false;
  };
  const p = (SO.chain || Promise.resolve()).then(run, run);
  SO.chain = p;
  return p;
}
async function soAct(r, verb, { item = null, note = '' } = {}) {
  const option = optOf(r, verb);
  if (!option) return;
  const key = r.id + (item || '');
  // One press per card at a time: the pressed button says it is sending until the server answers.
  if (SO.sending.has(r.id)) return;
  SO.sending.set(r.id, { verb, item }); renderSignoff();
  const ok = await soPress(r.id, option, { item, note });
  SO.sending.delete(r.id);
  if (ok) {
    SO.compose = SO.confirm = null; SO.menus.delete(item); delete SO.text[key];
    const after = S.recs.get(r.id);
    if (after.status === 'sleeping') toast(isReview(r) ? 'Parked. It moved to “Parked” under To review; put it back any time.' : 'Signed off. It moved to “On hold” below; start it from there any time.', { silent: false });
    else if (after.status === 'answered') SO.receipts[r.id] = { verb, all: !item && isStack(r), at: NOW() };
  }
  renderSignoff();
}
async function soRequest(r, it, request) {
  const key = r.id + it.key + request;
  if (SO.busy.has(key)) return;
  SO.busy.add(key); renderSignoff();
  let res = null;
  try { res = await post('/api/answer', { id: r.id, revision: r.revision, action: 'request', item: it.key, request }); } catch { res = null; }
  SO.busy.delete(key);
  if (res && res.ok) {
    S.recs.set(r.id, { ...(S.recs.get(r.id) || r), ...res.body.ask });
    if (res.body.ask.request.repeat) toast('Asked again. The earlier request was handled and the problem is still showing.', { tone: 'warn' });
    if (res.body.warning) toast(res.body.warning, { tone: 'warn', sticky: true });
  } else toast(`Couldn’t send that: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}.`, { tone: 'warn' });
  renderSignoff();
}
// The server's record of one row request: waiting, or handled with what firstmate said.
function soAsked(it, request, press, label, detail) {
  const q = (it.requests || {})[request];
  const again = q && q.state === 'handled';
  if (q && !again) return h('span', { class: 'signed' }, ico('check-c', 'ico--sm'), 'Asked, waiting', h('small', null, ' · ' + ago(Date.parse(q.at))));
  return [
    again ? h('span', { class: 'signed' }, ico('check-c', 'ico--sm'), 'Handled', h('small', null, ' · ' + (q.reply || 'asked ' + ago(Date.parse(q.at))) + ', but it is still showing')) : null,
    h('button', { type: 'button', class: 'abtn abtn--sm', onclick: press }, again ? 'Ask again' : label, h('small', null, again ? 'files a new request' : detail))];
}
async function soResume(r) {
  let res = null;
  try { res = await post('/api/answer', { id: r.id, revision: r.revision, action: 'wake' }); } catch { res = null; }
  if (!res || !res.ok) { toast(`Couldn’t bring it back: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}.`, { tone: 'warn' }); return; }
  S.recs.set(r.id, { ...r, ...res.body.ask });
  // A parked review only goes back on the list; a held sign-off goes ahead.
  if (isReview(r)) renderSignoff(); else await soAct(S.recs.get(r.id), 'go');
}
function soItemLine(r, it, i) {
  const a = it.answer;
  const small = (t) => h('small', null, ' · ' + t);
  if (isReview(r)) {
    const [icon, label] = { go: ['check-c', 'Done'], hold: ['clock', 'Parked'], drop: ['x', 'Not yours'] }[a.verb] || ['check-c', a.verb];
    return h('span', { class: 'signed' }, ico(icon, 'ico--sm'), label);
  }
  if (a.verb === 'hold') return h('span', { class: 'signed' }, ico('check-c', 'ico--sm'), 'Signed off', small('kept in draft'));
  if (a.verb === 'changes') return h('span', { class: 'signed', style: 'color:var(--info)' }, ico('send', 'ico--sm'), 'Sent back', small('with your note'));
  if (a.verb === 'drop') return h('span', { class: 'signed', style: 'color:var(--text-3)' }, ico('x', 'ico--sm'), 'Closing');
  const before = r.items.slice(0, i).filter((p) => !p.answer || p.answer.verb !== 'go');
  const nm = (p) => p.number || r.items.indexOf(p) + 1;
  const when = before.length ? `goes live after ${andList(before.map(nm))}` : i > 0 ? `goes live after ${nm(r.items[i - 1])}`
    : it.live && it.live.checks === 'fail' ? 'goes live once checks pass' : 'going live now';
  return h('span', { class: 'signed' }, ico('check-c', 'ico--sm'), 'Signed off', small(when));
}
function soItemRow(r, it, i) {
  const go = optOf(r, 'go'), a = it.answer;
  const busy = SO.sending.has(r.id);
  const mine = soSendingAs(r, 'go', it.key);
  const sub = itemSub(it), facts = liveFacts(it);
  const li = h('li', { class: 'it', 'data-key': it.key },
    h('span', { class: 'it__n' + (a && (a.verb === 'go' || a.verb === 'hold') ? ' it__n--ok' : ''), title: 'Merge order' }, a && (a.verb === 'go' || a.verb === 'hold') ? ico('check', 'ico--sm') : String(i + 1)),
    h('div', { class: 'it__main' }, h('div', { class: 'it__t' }, itemTitle(it, 'inline-file')), sub || facts.length ? h('div', { class: 'it__sub' }, sub ? h('span', { class: 'mono' }, sub) : null, facts) : null, itemThumb(it)),
    h('div', { class: 'it__side' }, a ? soItemLine(r, it, i) : [
      h('button', { type: 'button', class: 'tick' + (mine ? ' is-pending' : ''), disabled: busy || null, 'aria-busy': mine ? 'true' : null, title: `${go.tick || go.label}: ${go.detail || ''}`, onclick: () => soAct(r, 'go', { item: it.key, note: SO.text[r.id + '#note'] || '' }) }, mine ? spinner() : h('span', { class: 'box' }), mine ? 'Sending…' : go.tick || go.label),
      h('button', { type: 'button', class: 'more', disabled: busy || null, 'aria-label': 'Other choices for ' + itemName(it), 'aria-expanded': String(SO.menus.has(it.key)), onclick: () => { SO.menus.has(it.key) ? SO.menus.delete(it.key) : SO.menus.add(it.key); renderSignoff(); } }, ico('dots', 'ico--sm'))]));
  if (!a && SO.menus.has(it.key)) {
    li.append(h('div', { class: 'it__menu' }, ['hold', 'changes', 'drop'].map((v) => optOf(r, v)).filter(Boolean).map((o) => h('button', { type: 'button', class: 'abtn abtn--sm' + (soSendingAs(r, o.verb, it.key) ? ' is-pending' : ''), disabled: busy || null, onclick: () => {
      if (o.verb === 'hold') { SO.menus.delete(it.key); soAct(r, 'hold', { item: it.key }); } else if (o.verb === 'changes') { SO.compose = { id: r.id, item: it.key }; SO.confirm = null; SO.focus = 'compose'; renderSignoff(); } else { SO.confirm = { id: r.id, item: it.key }; SO.compose = null; renderSignoff(); }
    } }, o.label, h('small', null, soSendingAs(r, o.verb, it.key) ? SENDING : o.detail || '')))));
  }
  const l = it.live;
  if (l && l.checks === 'fail' && !a) {
    li.append(h('div', { class: 'it__alert it__alert--bad' }, ico('alert', 'ico--sm'), h('span', null, h('b', null, 'Not ready yet: '), `${(l.failing || []).join(', ') || 'a check'} failing. You can still sign it off; it goes live once they pass.`), h('span', { class: 'grow' }),
      soAsked(it, 'fix', () => soRequest(r, it, 'fix'), 'Have Firstmate fix it', 'a worker fixes the check; it stays here')));
  }
  if (l && l.comments && !a) {
    li.append(h('div', { class: 'it__alert it__alert--warn' }, ico('info', 'ico--sm'), h('span', null, h('b', null, `${l.commenter || 'Someone'} left ${plural(l.comments, 'comment')}`), l.comments_at ? ` ${ago(Date.parse(l.comments_at))}, after Firstmate finished this.` : ' after Firstmate finished this.'), h('span', { class: 'grow' }),
      soAsked(it, 'comments', () => soRequest(r, it, 'comments'), 'Have Firstmate answer them', 'it replies or fixes, then tells you here')));
  }
  return li;
}
function soThing(r) {
  const it = (r.items || [])[0];
  if (!it) return null;
  const st = subj(r);
  const sub = itemSub(it);
  return h('div', { class: 'thing' }, h('span', { class: 'thing__ico' }, ico(isReview(r) ? 'link' : st.icon)),
    h('div', { class: 'thing__main' }, h('div', { class: 'thing__t' }, itemTitle(it, 'inline-file')), sub ? h('div', { class: 'thing__p' }, sub) : null, itemThumb(it)),
    h('div', { class: 'facts' }, [...(r.chips || []).map((c) => h('span', { class: 'fact fact--sm' }, c)), ...liveFacts(it)]));
}
function soReceipt(r) {
  const rc = SO.receipts[r.id];
  const go = optOf(r, 'go');
  const text = { go: (isReview(r) ? 'Marked done. ' : 'Sent. ') + (rc.all ? go.detail_all || go.detail : go.detail), changes: 'Sent back with your note. It returns here when fixed.', drop: 'Sent. ' + (optOf(r, 'drop')?.detail || '').replace(', after you confirm', ''), hold: 'Signed off and on hold.' }[rc.verb];
  return h('div', { class: 'handed' }, ico('check-c', 'ico--sm'), h('span', null, text));
}
function soActions(r) {
  const left = unanswered(r), n = left.length, all = n === (r.items || []).length;
  const go = optOf(r, 'go');
  const key = r.id;
  const busy = SO.sending.has(r.id);
  const sendingKids = (verb, item, kids) => (soSendingAs(r, verb, item) ? [spinner(), SENDING] : kids);
  if (SO.receipts[r.id] && r.status === 'answered') return soReceipt(r);
  if ((r.items || []).length && !left.length) return h('div', { class: 'handed' }, ico('check-c', 'ico--sm'), h('span', null, 'Every item has your answer. Firstmate works through them in order; the card leaves once they are done.'));
  const target = SO.compose && SO.compose.id === r.id ? SO.compose : null;
  if (target) {
    const ta = h('textarea', { 'aria-label': 'What needs to change', 'data-f': 'compose', placeholder: target.item ? `What should change in ${target.item}?` : 'What should change?', oninput: (e) => { SO.text[key + (target.item || '')] = e.target.value; } });
    ta.value = SO.text[key + (target.item || '')] || '';
    const changes = optOf(r, 'changes');
    return h('div', { class: 'compose' }, ta, h('div', { class: 'compose__row' },
      h('button', { type: 'button', class: 'btn btn--sm btn--primary', disabled: busy || null, 'aria-busy': busy ? 'true' : null, onclick: () => { const t = ta.value.trim(); if (!t) { ta.focus(); return; } soAct(r, 'changes', { item: target.item, note: t }); } }, ...sendingKids('changes', target.item, [ico('send', 'ico--sm'), 'Send to Firstmate'])),
      h('button', { type: 'button', class: 'btn btn--sm btn--quiet', disabled: busy || null, onclick: () => { SO.compose = null; renderSignoff(); } }, 'Cancel'), h('span', null, changes ? changes.detail : '')));
  }
  const cf = SO.confirm && SO.confirm.id === r.id ? SO.confirm : null;
  if (cf) {
    const it = cf.item ? r.items.find((x) => x.key === cf.item) : null;
    const what = it ? itemName(it) : r.subject === 'pr' ? `all ${n} PRs` : r.subject === 'branch' ? `the branch ${(r.items[0] && r.items[0].branch) || ''}`.trim() : 'this item';
    const commits = r.items[0] && r.items[0].commits;
    const ask = isReview(r) ? `Take ${it ? what : 'this review'} off your list? Nobody else is told.`
      : r.subject === 'pr' || r.subject === 'prready' ? `Close ${what} on GitHub? The branches stay; you can reopen them.`
      : r.subject === 'branch' ? `Delete ${what}? ${commits ? `Its ${plural(commits, 'commit')} are lost.` : 'Its commits are lost.'}` : `Close ${what} in your backlog?`;
    return h('div', { class: 'confirm' }, ico('alert', 'ico--sm'), h('span', null, ask), h('span', { class: 'grow' }),
      h('button', { type: 'button', class: 'btn btn--sm btn--warn', disabled: busy || null, 'aria-busy': busy ? 'true' : null, onclick: () => soAct(r, 'drop', { item: cf.item, note: SO.text[key + '#note'] || '' }) }, ...sendingKids('drop', cf.item, [isReview(r) ? 'Take it off' : r.subject === 'branch' ? 'Delete it' : 'Close it'])),
      h('button', { type: 'button', class: 'btn btn--sm btn--quiet', disabled: busy || null, onclick: () => { SO.confirm = null; renderSignoff(); } }, 'Keep it'));
  }
  const stack = isStack(r) && (r.items || []).length > 1;
  const label = stack ? (all ? subst(go.label_all, n) || go.label : subst(go.label_rest, n) || go.label) : go.label;
  const then = stack ? go.detail_all || go.detail : go.detail;
  const note = () => SO.text[key + '#note'] || '';
  const btn = (o, cls, fn, verb = null) => {
    const on = verb && soSendingAs(r, verb);
    return h('button', { type: 'button', class: 'abtn' + (cls ? ' ' + cls : '') + (on ? ' is-pending' : ''), disabled: busy || null, 'aria-busy': on ? 'true' : null, onclick: fn },
      o.label, h('small', null, ...(on ? [spinner(), SENDING] : [o.detail || ''])));
  };
  const kids = [h('div', { class: 'acts' + (busy ? ' is-sending' : '') },
    r.subject === 'design' && (r.items || []).length > 1 ? null : btn({ label, detail: then }, 'abtn--primary', () => soAct(r, 'go', { note: note() }), 'go'),
    optOf(r, 'hold') ? btn(optOf(r, 'hold'), '', () => soAct(r, 'hold', { note: note() }), 'hold') : null,
    optOf(r, 'changes') ? btn(optOf(r, 'changes'), '', () => { SO.compose = { id: r.id, item: null }; SO.confirm = null; SO.focus = 'compose'; renderSignoff(); }) : null,
    optOf(r, 'drop') ? btn(optOf(r, 'drop'), 'abtn--quiet', () => { SO.confirm = { id: r.id, item: null }; SO.compose = null; renderSignoff(); }) : null)];
  if (SO.notes.has(key)) {
    const ta = h('textarea', { 'aria-label': 'Note to Firstmate', 'data-f': 'note', placeholder: 'Optional: a note that goes with whichever button you press', oninput: (e) => { SO.text[key + '#note'] = e.target.value; } });
    ta.value = note();
    kids.push(h('div', { class: 'compose' }, ta));
  } else kids.push(h('button', { type: 'button', class: 'btn btn--sm btn--quiet', style: 'margin-top:6px', onclick: () => { SO.notes.add(key); SO.focus = 'note'; renderSignoff(); } }, '+ Add a note to your answer'));
  return kids;
}
// The age at the end of a closed row whose wait is not on the captain's clock, so it never turns amber.
const soAgo = (at, what) => (Number.isFinite(at) ? h('span', { class: 'so__ago age', title: `${what} ${ago(at)}` }, short(NOW() - at)) : null);
function soCard(r) {
  const st = subj(r);
  const open = soOpen(r.id);
  const n = (r.items || []).length, left = unanswered(r).length;
  const rv = isReview(r);
  const created = Date.parse((rv && r.requested_at) || r.created_at);
  const days = Math.floor((NOW() - created) / DAY);
  const ctx = soContext(r);
  const look = FmOrder.needsLook(r);
  const old = !rv && NOW() - created >= DAY;
  const el = h('article', { class: 'so' + (r.urgent ? ' so--urgent' : '') + (old ? ' so--old' : ''), id: r.id, 'data-open': String(open) });
  const when = `${rv ? 'asked' : 'finished'} ${ago(created)}`;
  // Several designs to choose between take their go one design at a time, so the row only opens the card.
  const pickOne = !open && !rv && r.subject === 'design' && n > 1;
  const go = !open && !rv && !pickOne && unanswered(r).length === n ? optOf(r, 'go') : null;
  const goLabel = go && (isStack(r) && n > 1 ? subst(go.label_all, n) || go.label : go.label);
  el.append(h('div', { class: 'so__head' },
    h('button', { type: 'button', class: 'so__fold', 'aria-expanded': String(open), 'aria-label': (open ? 'Fold ' : 'Unfold ') + r.title, onclick: () => { setSoOpen(r.id, !open); renderSignoff(); } }, ico('chev', 'ico--sm')),
    h('span', { class: 'kind ' + st.cls, title: st.tag }, ico(st.icon, 'ico--sm'), h('span', { class: 'kind__w' }, r.subject === 'pr' && n > 1 ? `Draft PRs · ${n} in order` : st.tag)),
    h('h3', { class: 'so__t', title: voice(r.title) }, voice(r.title)),
    r.urgent ? h('span', { class: 'urgent', title: r.urgent }, 'Urgent') : null,
    h('span', { class: 'grow', style: 'flex:1' }),
    h('span', { class: 'so__meta' }, !open && n > 1 && left < n ? `${n - left} of ${n} ${rv ? 'done' : 'signed off'} · ` : '', !open && look ? h('span', { class: 'stale-tag' }, 'needs a look · ') : '',
      days >= 3 ? h('span', { class: 'stale-tag' }, when) : rv ? when : h('span', { class: 'age ' + ageCls(NOW() - created) }, when), ' · ', h('span', { class: 'qid' }, r.id)),
    open ? null : h('span', { class: 'so__ago age ' + ageCls(NOW() - created), title: when }, short(NOW() - created)),
    go ? h('button', { type: 'button', class: 'btn btn--sm btn--primary so__go', disabled: SO.sending.has(r.id) || null, title: [goLabel, go.detail].filter(Boolean).join(': '), onclick: () => soAct(r, 'go', { note: '' }) },
      ...(soSendingAs(r, 'go') ? [spinner(), SENDING] : [h('span', { class: 'go__l' }, goLabel), h('span', { class: 'go__s' }, goShort(goLabel))])) : null,
    pickOne ? h('button', { type: 'button', class: 'btn btn--sm so__go so__pick', title: `Open the card to pick one of the ${n} designs`, onclick: () => { setSoOpen(r.id, true); renderSignoff(); } },
      h('span', { class: 'go__l' }, 'Pick one'), h('span', { class: 'go__s' }, 'Pick')) : null,
    open ? null : soMore(r)));
  if (!open && SO.menus.has('card:' + r.id)) el.append(soMenu(r));
  if (rv || r.urgent) {
    el.append(h('p', { class: 'so__who' }, rv ? `Asked by ${r.requested_by || 'someone'}` : null, rv && r.urgent ? ' · ' : null, r.urgent ? h('b', null, r.urgent) : null));
  }
  if (ctx.sum) el.append(h('p', { class: 'so__sum' }, ctx.sum));
  const body = h('div', { class: 'so__body' });
  if (ctx.order && n > 1) body.append(h('div', { class: 'so__note' }, ico('info', 'ico--sm'), h('div', null, h('b', null, 'Merge order: '), ctx.order)));
  if (isStack(r) && n) body.append(h('ol', { class: 'so__items' }, r.items.map((it, i) => soItemRow(r, it, i))));
  else if (n) body.append(soThing(r));
  if (ctx.points.length) body.append(h('ul', { class: 'points' }, ctx.points.map((p) => h('li', null, p))));
  body.append(...[soActions(r)].flat());
  const from = rv ? `${r.requested_by || 'Someone'} asked you for this review; Firstmate is tracking it for you`
    : r.source === 'github-drafts' ? `From your GitHub drafts${r.checked_at ? `, checked ${ago(Date.parse(r.checked_at))}` : ''}`
    : r.source === 'github-mergeable' ? `From your GitHub PRs${r.checked_at ? `, checked ${ago(Date.parse(r.checked_at))}` : ''}` : 'Filed by Firstmate';
  body.append(h('div', { class: 'so__foot' }, h('span', null, from)));
  el.append(body);
  return el;
}
// A row's go-ahead in a word or two, for a pane too narrow for the whole label: "Approve: build it" reads "Approve".
const goShort = (label) => { const t = String(label).split(/[:·(]/)[0].trim(); return /^go\b/i.test(t) ? 'Go' : t; };
// A folded sign-off keeps its other choices one press away, behind ⋯.
function soMore(r) {
  const k = 'card:' + r.id, on = SO.menus.has(k);
  return h('button', { type: 'button', class: 'btn btn--sm btn--quiet so__more', disabled: SO.sending.has(r.id) || null, 'aria-label': 'More choices for ' + r.title, 'aria-expanded': String(on), title: 'More choices',
    onclick: () => { on ? SO.menus.delete(k) : SO.menus.add(k); renderSignoff(); } }, ico('dots', 'ico--sm'));
}
function soMenu(r) {
  const k = 'card:' + r.id;
  const unfold = (then) => () => { SO.menus.delete(k); setSoOpen(r.id, true); then(); renderSignoff(); };
  const opts = [
    optOf(r, 'hold') ? [optOf(r, 'hold'), () => { SO.menus.delete(k); soAct(r, 'hold', { note: '' }); }] : null,
    optOf(r, 'changes') ? [optOf(r, 'changes'), unfold(() => { SO.compose = { id: r.id, item: null }; SO.confirm = null; SO.focus = 'compose'; })] : null,
    optOf(r, 'drop') ? [optOf(r, 'drop'), unfold(() => { SO.confirm = { id: r.id, item: null }; SO.compose = null; })] : null,
    [{ label: 'Add a note', detail: 'goes with whichever button you press' }, unfold(() => { SO.notes.add(r.id); SO.focus = 'note'; })],
    [{ label: 'Open the full card', detail: 'every item and choice' }, unfold(() => {})],
  ].filter(Boolean);
  return h('div', { class: 'so__menu' }, opts.map(([o, fn]) => h('button', { type: 'button', class: 'abtn abtn--sm', disabled: SO.sending.has(r.id) || null, onclick: fn }, o.label, h('small', null, o.detail || ''))));
}
// The words for each group of Your queue; which records belong to a group is order.cjs's call.
const GROUP_TEXT = {
  review: {
    title: 'To review', sub: 'reviews other people asked you for', sum: rvSummary,
    none: 'Nothing to review',
    tip: () => (S.draftsOn ? 'Shows reviews and work Firstmate filed for you, and your draft PRs on GitHub' : 'Shows reviews and work Firstmate filed for you'),
    heldTitle: (n) => `Parked ${n}`, back: () => 'Put it back',
  },
  signoff: {
    title: 'To sign off', sub: 'finished Firstmate work waiting on your go-ahead', sum: soSummary,
    none: 'Nothing to sign off',
    tip: () => 'Nothing goes live, lands or starts before you say so',
    heldTitle: (n) => `On hold, signed off ${n}`, back: (r) => (optOf(r, 'go') || {}).label || 'Go ahead',
  },
};
function queueGroup(g) {
  const t = GROUP_TEXT[g], shown = qShown(g), held = qHeld(g), waiting = qWaiting(g);
  const oldest = waiting.reduce((m, r) => Math.min(m, Date.parse(r.created_at) || Infinity), Infinity);
  // A group's folded count sits on its own header line; an empty group is that one quiet line.
  const fold = held.length ? h('details', { class: 'onhold', open: foldOf('onhold:' + g, false) || null, ontoggle: (e) => setFold('onhold:' + g, e.target.open) }, h('summary', null, t.heldTitle(held.length)),
    h('ul', null, held.map((r) => { const at = Date.parse(r.created_at); return h('li', { 'data-key': r.id, class: 'so', 'data-open': 'false' }, h('div', { class: 'so__head' },
      h('span', { class: 'kind ' + subj(r).cls, title: subj(r).tag }, ico(subj(r).icon, 'ico--sm'), h('span', { class: 'kind__w' }, subj(r).tag)), h('span', { class: 'so__t', title: voice(r.title) }, voice(r.title)), h('span', { class: 'grow' }),
      Number.isFinite(at) ? h('span', { class: 'so__meta' }, ago(at)) : null, soAgo(at, 'filed'),
      h('button', { type: 'button', class: 'btn btn--sm btn--primary so__go', onclick: () => soResume(r) }, t.back(r)))); }))) : null;
  return h('div', { class: 'qgroup' + (shown.length ? '' : ' qgroup--empty'), id: 'grp-' + g },
    h('div', { class: 'qgroup__h' }, h('h3', { class: 'qgroup__t', id: 'h-' + g, title: t.tip() }, t.title), h('span', { class: 'count' }, waiting.length),
      Number.isFinite(oldest) && g === 'signoff' ? h('span', { class: 'age ' + ageCls(NOW() - oldest) }, `oldest ${short(NOW() - oldest)}`) : null,
      shown.length ? h('span', { class: 'qgroup__sub' }, t.sub) : h('span', { class: 'qgroup__sub' }, t.none), fold),
    shown.map(soCard));
}
function renderSignoff({ held = false } = {}) {
  const host = $('#soSec');
  if (!host) return;
  const groups = Object.keys(QGROUPS);
  const keys = groups.flatMap((g) => [...qShown(g), ...qHeld(g)].map((r) => r.id));
  if (held && S.soKeys && keys.join() !== S.soKeys.join()) {
    const was = new Set(S.soKeys), now = new Set(keys);
    S.moveNew += keys.filter((k) => !was.has(k)).length + S.soKeys.filter((k) => !now.has(k)).length || 1;
    return;
  }
  S.soKeys = keys;
  const any = groups.some((g) => qShown(g).length || qHeld(g).length);
  host.hidden = !any;
  if (!any) { host.replaceChildren(); return; }
  const open = foldOf('sec:signoff');
  host.dataset.open = String(open);
  const waiting = groups.map((g) => [g, qWaiting(g)]);
  const total = waiting.reduce((n, [, rs]) => n + rs.length, 0);
  const sum = waiting.filter(([, rs]) => rs.length).map(([g, rs]) => GROUP_TEXT[g].sum(rs)).join(' · ') || 'nothing waiting';
  keepFocus(host, () => {
    host.replaceChildren(
      h('button', { type: 'button', class: 'fold__h', 'aria-expanded': String(open), 'aria-controls': 'soBody', onclick: () => { setFold('sec:signoff', !open); renderSignoff(); } },
        ico('chev', 'ico--sm fold__chev'), h('h2', { class: 'fold__t', id: 'h-queue' }, 'Your queue'),
        total ? h('span', { class: 'count' }, total) : null, h('span', { class: 'fold__sum' }, open ? '' : sum)),
      h('div', { class: 'fold__b', id: 'soBody' },
        h('p', { class: 'fold__d' }, 'Slower things that wait for you. Nothing here blocks Firstmate; urgent ones come first and are marked.'),
        groups.map(queueGroup)));
    if (!open) host.querySelector('.fold__b').hidden = true;
  });
  if (SO.focus) { const t = host.querySelector(`[data-f="${SO.focus}"]`); SO.focus = null; t?.focus(); }
  cutSoon(host);
  updateSoJump();
}
function initFolds() {
  const q = $('#qFold');
  const applyQ = () => {
    const open = foldOf('sec:questions');
    $('#qBody').hidden = !open;
    q.setAttribute('aria-expanded', String(open));
    q.setAttribute('aria-label', open ? 'Fold the questions' : 'Unfold the questions');
    renderNowHead();
  };
  q.addEventListener('click', () => { setFold('sec:questions', !foldOf('sec:questions')); applyQ(); });
  applyQ();
  for (const panel of $$('.panel')) {
    const title = $('.panel__t', panel);
    if (!title) continue;
    const key = 'rail:' + title.id;
    const b = h('button', { type: 'button', class: 'panel__fold' }, ico('chev', 'ico--sm'));
    const apply = () => { const open = foldOf(key); panel.classList.toggle('is-folded', !open); b.setAttribute('aria-expanded', String(open)); b.setAttribute('aria-label', (open ? 'Fold ' : 'Unfold ') + title.textContent); };
    b.addEventListener('click', () => { setFold(key, !foldOf(key)); apply(); });
    $('.panel__h', panel).prepend(b);
    apply();
  }
}

/* ================= Bridge: header counters, Your move, the PRs pane and the Crew pane ================= */
const BR = { prTab: store.get('pr-tab', 'mine'), stage: null, crew: store.get('crew-show', 'all'), open: new Set() };
const PR_STAGES = [
  { id: 'draft', label: 'Draft', short: 'draft' }, { id: 'review', label: 'In review', short: 'review' }, { id: 'changes', label: 'Changes asked', short: 'changes' },
  { id: 'approved', label: 'Approved', short: 'approved' }, { id: 'queue', label: 'Merge queue', short: 'queue' }, { id: 'merged', label: 'Merged today', short: 'merged' },
];
const STEPS = {
  ship: { names: ['Started', 'Building', 'Checking', 'PR open', 'In review', 'Landed'], at: { started: 0, building: 1, checking: 2, pr: 3, review: 4, landed: 5 } },
  scout: { names: ['Started', 'Researching', 'Writing up', 'Report ready'], at: { started: 0, researching: 1, writing: 2, report: 3 } },
};
const LOOK_WORD = FmOrder.CREW_WORD;
// What each crew state word means, on hover, so no label needs guessing.
const LOOK_TIP = {
  blocked: 'Its work waits on your answer to an open question',
  stuck: 'It reported a snag; its home is untangling it, nothing needed from you',
  unknown: 'Its current state could not be read; its home is checking, nothing needed from you',
  silent: 'Running, with no sign of life for over half an hour; its home is checking',
  ended: 'Its session has closed: nothing is running, nothing needed from you',
  idle: 'Sitting at its prompt between turns: nothing is running, nothing needed from you',
};
const short = (ms) => { const m = Math.max(0, Math.round(ms / MIN)); return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`; };
const ageCls = (ms) => (ms >= DAY ? 'a3' : ms >= 4 * HOUR ? 'a2' : 'a1');
const bridgeCounts = () => FmOrder.counts(S.snap.asks, S.snap.waiting_holds || [], { prs: S.snap.prs, fleet: S.snap.fleet, now: NOW() });
const prRefOf = (url) => { const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(String(url || '')); return m ? `${m[1]}#${m[2]}` : null; };

function goNow(sel) {
  if (S.view !== 'now') setView('now');
  const el = $(sel);
  if (el) { el.scrollIntoView({ block: 'start', behavior: reduced() ? 'instant' : 'smooth' }); flashEl(el); }
}
function goPrs(tab) { BR.prTab = tab; BR.stage = null; store.set('pr-tab', tab); renderPrs(); goNow('#panePrs'); }
function goCrew(show) { BR.crew = show; store.set('crew-show', show); renderCrew(); goNow('#paneCrew'); }
function goWorker(id) {
  if (BR.crew !== 'all' && !$(`#crewBody [data-w="${CSS.escape(id)}"]`)) BR.crew = 'all';
  BR.open.add(id); renderCrew();
  const row = $(`#crewBody [data-w="${CSS.escape(id)}"]`);
  if (row) { row.scrollIntoView({ block: 'nearest' }); flashEl(row); }
}
function linkRows(sel, on) { if (sel) for (const el of $$(sel)) el.classList.toggle('is-linked', on); }

function renderCounters() {
  const box = $('#ctrs');
  if (!S.snap) return;
  const c = bridgeCounts();
  // Each counter carries a long and a short label; the short one shows where the header is narrow.
  const ctr = (key, n, [long, brief], cls, title, go) => h('button', { type: 'button', class: 'ctr' + (n ? (cls ? ' ' + cls : '') : ' zero'), 'data-go': key, title, onclick: go },
    n === null ? null : h('b', null, String(n)), h('span', { class: 'ctr__l' }, n === null ? null : ' ', long), h('span', { class: 'ctr__s' }, n === null ? null : ' ', brief));
  const kids = [
    ctr('answer', c.needs_you, ['to answer', 'to answer'], 'bad', 'Questions work is blocked on', () => goNow('#nowMain')),
    ctr('signoff', c.signoff, c.signoff_old ? [`to sign off · ${c.signoff_old} over a day`, ['to sign off', h('span', { class: 'ctr__x' }, ` · ${c.signoff_old} >1d`)]] : ['to sign off', 'to sign off'], c.signoff_old ? 'bad' : 'warn', 'Finished work waiting on your go-ahead', () => goNow('#grp-signoff')),
  ];
  if (c.prs_open !== null) {
    kids.push(c.prs_open ? ctr('prs', c.prs_need, [`of ${c.prs_open} PRs need you`, 'PRs need you'], c.prs_need_bad ? 'bad' : 'warn', 'Your open PRs that nobody is moving', () => goPrs('mine'))
      : ctr('prs', null, ['no open PRs', 'no open PRs'], '', 'You have no open PRs', () => goPrs('mine')),
    ctr('asked', c.prs_asked, [`review${c.prs_asked === 1 ? '' : 's'} asked of you`, 'asked of you'], '', 'PRs where someone asked for your review', () => goPrs('asked')));
  }
  kids.push(ctr('running', c.running, ['running', 'running'], '', 'Workers running across every home', () => goCrew('running')));
  if (c.workers_blocked) kids.push(ctr('crew', c.workers_blocked, [`crew wait${c.workers_blocked === 1 ? 's' : ''} on you`, 'crew wait'], 'warn', 'Workers whose work waits on your answer', () => goCrew('look')));
  box.replaceChildren(...kids);
}

function renderMove() {
  const c = bridgeCounts();
  $('#moveSub').textContent = c.needs_you + c.signoff ? `${c.needs_you} to answer · ${c.signoff} to sign off` : 'all clear';
  const fm = activeTray().filter((t) => t.stage !== 'done' && t.stage !== 'failed').length + prsWithFirstmate().length;
  // Two toggles open a drawer over the bottom of the pane; only the captain opens or closes it.
  const tab = (k, label, n) => h('button', { type: 'button', class: 'mf-tab' + (S.drawer === k ? ' is-on' : ''), id: 'mf-' + k, 'aria-expanded': String(S.drawer === k), 'aria-controls': 'moveRail', onclick: () => setDrawer(S.drawer === k ? null : k) },
    label + ' ', h('b', null, String(n)));
  $('#moveFoot').replaceChildren(tab('fm', 'With Firstmate', fm), tab('wait', 'Waiting on others', S.waits.length));
  $('#moveRail').style.bottom = $('#moveFoot').offsetHeight + 'px';
}
function setDrawer(k) {
  if (!bridgeOn()) { if (k) $(k === 'fm' ? '#trayH' : '#waitH')?.scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' }); return; }
  const back = document.activeElement?.closest?.('.mf-tab')?.id;
  S.drawer = k;
  $('#moveRail').onkeydown = (e) => { if (e.key === 'Escape' && S.drawer) { e.stopPropagation(); const was = S.drawer; setDrawer(null); $('#mf-' + was)?.focus(); } };
  $('#paneMove').dataset.drawer = k || '';
  $('#moveRail').scrollTop = 0;
  renderMove();
  if (back) $('#' + back)?.focus({ preventScroll: true });
}

/* ---------- PRs ---------- */
function cks(p) {
  const f = p.failing_checks || [];
  const text = { pass: '✓ checks', fail: `✗ ${f[0] || 'checks'}`, pending: '● checks', none: '– no checks' }[p.checks] || '– checks';
  return h('span', { class: 'cks ' + (p.checks || 'none'), title: `checks ${p.checks || 'unknown'}${f.length ? ': ' + f.join(', ') : ''}` }, text);
}
function revPill(p) {
  if (p.review === 'approved') return h('span', { class: 'pill ok' }, 'approved');
  if (p.review === 'changes') return h('span', { class: 'pill warn' }, 'changes asked');
  const rq = p.requested || [];
  if (rq.length) return h('span', { class: 'pill ghost pr__rv', title: rq.join(', ') }, rq.length > 1 ? `${rq[0]} +${rq.length - 1}` : rq[0]);
  return p.stage === 'draft' ? null : h('span', { class: 'pill ghost' }, 'no reviewer');
}
function stagePill(p) {
  const s = PR_STAGES.find((x) => x.id === p.stage) || PR_STAGES[1];
  const cls = { draft: '', review: 'info', changes: 'warn', approved: 'ok', queue: 'acc', merged: 'mrg' }[s.id];
  return h('span', { class: 'pill ' + cls }, s.id === 'queue' && p.merge_queue ? `merge queue #${p.merge_queue.position}` : s.label.toLowerCase());
}
// A PR the captain handed to Firstmate carries a tag until Firstmate has it, then a quieter one.
function prTag(p) {
  const s = p.with_firstmate;
  if (!s) return null;
  return s.acknowledged ? h('span', { class: 'tag tag--fm is-has', title: `You sent: ${s.note || ''}` }, 'Firstmate has it')
    : h('span', { class: 'tag tag--fm', title: `You sent: ${s.note || ''}` }, 'With Firstmate · ', h('span', { 'data-ago': Date.parse(s.at) }, short(NOW() - Date.parse(s.at))));
}
function prRow(p, asked) {
  const need = asked ? null : p.need;
  const w = p.worker && p.live ? p.worker : null;
  const days = Number(p.age_days) || 0;
  const pc = BR.pc && BR.pc.url === p.url ? BR.pc : null;
  const act = (kind) => (e) => { e.stopPropagation(); prCompose(p, kind); };
  const row = h('div', {
    class: 'pr' + (need ? ' need' + (need.level === 'warn' ? ' w' : '') : '') + (pc ? ' is-acting' : ''), 'data-key': p.url, 'data-pr': p.url,
    onmouseenter: () => linkRows(w && `#crewBody [data-w="${CSS.escape(w.id)}"]`, true), onmouseleave: () => linkRows(w && `#crewBody [data-w="${CSS.escape(w.id)}"]`, false),
  },
  h('div', { class: 'pr__t' }, h('a', { href: p.url, target: '_blank', rel: 'noopener', class: 'pr__a' }, cut(p.title))),
  h('div', { class: 'pr__m' }, h('span', { class: 'ref' }, p.ref), prTag(p),
    asked ? [h('span', null, `by ${p.author || 'someone'}`), p.why ? h('span', { class: 'why' + (p.review === 'changes' ? ' warn' : '') }, p.why) : null]
      : need ? h('span', { class: 'why ' + need.level }, need.text) : [revPill(p), p.sync === 'conflict' ? h('span', { class: 'pill bad' }, 'conflict') : p.sync === 'behind' ? h('span', { class: 'pill ghost' }, 'behind') : null],
    w ? h('button', { type: 'button', class: 'pr__w', title: 'A worker owns this PR: show it in Crew', onclick: () => goWorker(w.id) }, ico('anchor', 'ico--sm'), w.label) : null),
  h('div', { class: 'pr__r' }, asked ? null : stagePill(p), h('span', { class: 'pr__ck' }, cks(p), h('span', { class: 'age' }, days ? days + 'd' : 'today'))),
  // The actions float over the pill column, so showing them never resizes the row.
  h('div', { class: 'pr__acts' },
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'pr-send', title: 'Send this PR to Firstmate with a note', 'aria-pressed': String(pc?.kind === 'send'), onclick: act('send') }, '→ Firstmate'),
    h('button', { type: 'button', class: 'btn btn--sm', 'data-f': 'pr-dismiss', title: 'Take this PR off your list, with a reason', 'aria-pressed': String(pc?.kind === 'dismiss'), onclick: act('dismiss') }, 'Dismiss')));
  return pc ? [row, prComposer(p, pc)] : row;
}
const PR_REASON_TEXT = { personal: 'Personal repo', 'not-mine': 'Not mine to act on', closing: 'I’ll close it', other: 'Other…' };
const newRequest = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
function prCompose(p, kind) {
  if (BR.pc && BR.pc.url === p.url && BR.pc.kind === kind) { BR.pc = null; renderPrs(); return; }
  BR.pc = { url: p.url, kind, reason: null, scope: 'pr', note: '', request: newRequest(), busy: false, error: null };
  BR.focus = kind === 'send' ? 'pr-note' : 'pr-reason';
  renderPrs();
}
function prComposer(p, pc) {
  const close = () => { BR.pc = null; BR.focus = null; renderPrs(); $(`#prBody [data-pr="${CSS.escape(p.url)}"] [data-f="pr-${pc.kind}"]`)?.focus(); prHold.check(); };
  const keys = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  const base = { class: 'pr__comp', 'data-comp': p.url, 'data-key': 'comp:' + p.url, onkeydown: keys };
  const err = pc.error ? h('div', { class: 'pr__err', role: 'alert' }, ico('alert', 'ico--sm'), pc.error) : null;
  if (pc.kind === 'dismiss') {
    const chips = h('div', { class: 'chips', role: 'radiogroup', 'aria-label': 'Why' }, Object.entries(PR_REASON_TEXT).map(([k, label], i) => h('button', {
      type: 'button', class: 'chip', role: 'radio', 'aria-checked': String(pc.reason === k), 'data-f': i ? 'pr-reason-' + k : 'pr-reason',
      onclick: () => { pc.reason = k; pc.scope = k === 'personal' ? 'repo' : 'pr'; BR.focus = k === 'other' ? 'pr-note' : null; renderPrs(); },
    }, label)));
    const radio = (v, label) => h('label', { class: 'pr__scope' }, h('input', { type: 'radio', name: 'pr-scope', value: v, checked: pc.scope === v || null, onchange: () => { pc.scope = v; } }), label);
    const note = pc.reason === 'other' ? h('input', { type: 'text', class: 'pr__note', 'data-f': 'pr-note', maxlength: '300', placeholder: 'Why? Firstmate remembers it', value: pc.note, oninput: (e) => { pc.note = e.target.value; } }) : null;
    return h('div', { ...base, 'data-sig': JSON.stringify([pc.kind, pc.reason, pc.busy, pc.error]) }, h('div', { class: 'pr__comp-h' }, 'Dismiss ', h('b', null, p.ref)), chips, note,
      h('div', { class: 'pr__scopes' }, radio('pr', 'Just this PR'), radio('repo', `Every PR in ${p.repo}`)), err,
      h('div', { class: 'pr__comp-f' }, h('button', { type: 'button', class: 'btn btn--sm btn--quiet', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'btn btn--sm btn--primary', 'data-f': 'pr-go', disabled: !pc.reason || pc.busy || null, 'aria-busy': pc.busy ? 'true' : null, onclick: () => prSubmit(p, pc) }, pc.busy ? 'Dismissing…' : 'Dismiss')));
  }
  const quick = [p.stage === 'draft' ? 'Take it out of draft' : null, p.sync === 'conflict' ? 'Fix the conflicts' : null, 'Close it'].filter(Boolean);
  const ta = h('input', { type: 'text', class: 'pr__note', 'data-f': 'pr-note', maxlength: '500', placeholder: 'What should Firstmate do with it?', value: pc.note,
    oninput: (e) => {
      pc.note = e.target.value;
      const comp = e.target.closest('.pr__comp'), go = $('[data-f="pr-go"]', comp);
      if (go) go.disabled = !pc.note.trim() || pc.busy;
      $$('.chip', comp).forEach((b) => b.setAttribute('aria-pressed', String(b.textContent === pc.note)));
    },
    onkeydown: (e) => { if (e.key === 'Enter' && pc.note.trim()) { e.preventDefault(); prSubmit(p, pc); } } });
  return h('div', { ...base, 'data-sig': JSON.stringify([pc.kind, quick, pc.busy, pc.error]) }, h('div', { class: 'pr__comp-h' }, 'Send ', h('b', null, p.ref), ' to Firstmate'),
    h('div', { class: 'chips' }, quick.map((q) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(pc.note === q), onclick: () => { pc.note = q; BR.focus = 'pr-note'; renderPrs(); } }, q))),
    ta, err,
    h('div', { class: 'pr__comp-f' }, h('button', { type: 'button', class: 'btn btn--sm btn--quiet', onclick: close }, 'Cancel'),
      h('button', { type: 'button', class: 'btn btn--sm btn--primary', 'data-f': 'pr-go', disabled: !pc.note.trim() || pc.busy || null, 'aria-busy': pc.busy ? 'true' : null, onclick: () => prSubmit(p, pc) }, ico('send', 'ico--sm'), pc.busy ? 'Sending…' : 'Send')));
}
async function prSubmit(p, pc) {
  if (pc.busy) return;
  const dismiss = pc.kind === 'dismiss';
  const body = dismiss ? { url: p.url, scope: pc.scope, reason: pc.reason, note: pc.reason === 'other' ? pc.note.trim() : '' } : { url: p.url, note: pc.note.trim() };
  const now = { words: JSON.stringify(body), key: pc.scope === 'repo' ? `repo:${p.repo.toLowerCase()}` : p.url };
  let res = null, clear = true;
  // A failed try may still have reached Firstmate. The same words go again under the same request id, so
  // it never gets them twice; changed words are a new request, and a dismissal they replace is taken back
  // first, because the server keeps the first reason for a PR it already has as dismissed.
  const before = pc.sent && pc.sent.words !== now.words ? pc.sent : null;
  if (before) pc.request = newRequest();
  pc.busy = true; pc.error = null;
  pc.sent = pc.sent || now;
  renderPrs();
  try {
    if (before && dismiss) { res = await post('/api/pr/restore', { key: before.key, request: newRequest() }); clear = res.ok || res.status === 404; }
    if (clear) {
      pc.sent = now;
      res = await post(dismiss ? '/api/pr/dismiss' : '/api/pr/send', { ...body, request: pc.request });
    }
  } catch { res = null; }
  pc.busy = false;
  if (!res || !res.ok) {
    pc.error = `Didn’t go through: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}.`;
    renderPrs(); return;
  }
  if (BR.pc === pc) BR.pc = null;
  BR.focus = null;
  prHold.pass();
  if (res.body.warning) toast(res.body.warning, { tone: 'warn', sticky: true });
  else toast(pc.kind === 'dismiss' ? (pc.scope === 'repo' ? `Dismissed every PR in ${p.repo}. Firstmate will remember.` : 'Dismissed. Firstmate will remember why.') : 'Sent to Firstmate.');
  renderPrs();
}
async function prRestore(key, label) {
  let res = null;
  try { res = await post('/api/pr/restore', { key, request: newRequest() }); } catch { res = null; }
  if (!res || !res.ok) { toast(`Couldn’t restore it: ${res ? friendly(String(res.body.error || res.status), res.status) : 'Firstmate’s server isn’t answering'}.`, { tone: 'warn' }); return; }
  prHold.pass();
  toast(`${label} is back on your list.`);
}
// Dismissed PRs live only here, folded at the end: one line per PR, and one per repo.
function prDismissedFold(p) {
  const repos = (p.dismissed || []).filter((d) => d.scope === 'repo');
  const repoSet = new Set(repos.map((d) => d.key));
  const rows = [...(p.mine || []), ...(p.asked || [])].filter((x) => x.dismissed && !repoSet.has(x.dismissed.key));
  const n = rows.length + repos.length;
  if (!n) return null;
  const reason = (r) => (PR_REASON_TEXT[r] || r).replace('…', '');
  return h('details', { class: 'prd', open: foldOf('prs:dismissed', false) || null, ontoggle: (e) => setFold('prs:dismissed', e.target.open) },
    h('summary', null, `Dismissed ${n}`),
    h('ul', null,
      repos.map((d) => h('li', { 'data-key': d.key }, h('span', { class: 'grow' }, h('b', null, d.repo || d.key.slice(5)), ` · ${reason(d.reason)} · every PR`),
        h('button', { type: 'button', class: 'linkbtn', onclick: () => prRestore(d.key, d.repo || d.key.slice(5)) }, 'Restore'))),
      rows.map((x) => h('li', { 'data-key': x.dismissed.key }, h('span', { class: 'grow' }, h('a', { href: x.url, target: '_blank', rel: 'noopener' }, x.ref), ` ${x.title}`), h('span', { class: 'prd__why' }, ` · ${reason(x.dismissed.reason)}`),
        h('button', { type: 'button', class: 'linkbtn', onclick: () => prRestore(x.dismissed.key, x.ref) }, 'Restore')))));
}
// Rebuilding an open composer drops the caret, the focus and any key pressed meanwhile, so one that would
// come out the same stays in the page and the rows are replaced around it.
const compInputs = (el) => JSON.stringify($$('input', el).map((i) => (i.type === 'radio' ? i.checked : i.value)));
function placePrRows(body, rows) {
  const old = $('.pr__comp', body);
  const i = old ? rows.findIndex((k) => k.dataset.comp === old.dataset.comp) : -1;
  if (i < 0 || old.dataset.sig !== rows[i].dataset.sig || compInputs(old) !== compInputs(rows[i])) { body.replaceChildren(...rows); return; }
  const gone = [...body.children].filter((el) => el !== old);
  old.before(...rows.slice(0, i));
  old.after(...rows.slice(i + 1));
  gone.forEach((el) => el.remove());
}
function mergedRow(m) {
  return h('div', { class: 'pr', 'data-key': m.url },
    h('div', { class: 'pr__t' }, h('a', { href: m.url, target: '_blank', rel: 'noopener', class: 'trunc' }, m.title)),
    h('div', { class: 'pr__m' }, h('span', { class: 'ref' }, m.ref || '')),
    h('div', { class: 'pr__r' }, h('span', { class: 'pill mrg' }, `merged ${short(NOW() - Date.parse(m.at))} ago`)));
}
function renderPrs({ live = false } = {}) {
  const p = S.snap && S.snap.prs;
  const pane = $('#panePrs');
  if (!p) { pane.hidden = true; return; }
  pane.hidden = false;
  const off = p.status === 'off';
  // A row whose dismissal is still being sent keeps its composer, even once the server has the first try.
  const shown = (x) => FmOrder.prShown(x) || Boolean(BR.pc && BR.pc.sent && BR.pc.url === x.url);
  const mine = (p.mine || []).filter(shown), asked = (p.asked || []).filter(shown), merged = p.merged_today || [];
  pane.dataset.status = p.status;
  $('#prsSub').textContent = off ? 'not read from GitHub' : !p.checked_at ? 'checking GitHub…' : '';
  const tab = (id, label, n) => h('button', { type: 'button', 'data-prtab': id, 'aria-pressed': String(BR.prTab === id), onclick: () => { BR.prTab = id; BR.stage = null; store.set('pr-tab', id); renderPrs(); } }, `${label} ${n}`);
  $('#prTabs').hidden = off;
  $('#prTabs').replaceChildren(tab('mine', 'Yours', mine.length), tab('asked', 'Asked of you', asked.length), tab('merged', 'Merged', merged.length));
  const bar = $('#prStages');
  bar.hidden = off || BR.prTab !== 'mine' || !mine.length;
  if (!bar.hidden) {
    const n = (id) => (id === 'merged' ? merged.length : mine.filter((x) => x.stage === id).length);
    bar.replaceChildren(...PR_STAGES.map((s) => {
      const k = n(s.id);
      const b = h('button', { type: 'button', class: 'stg stg--' + s.id + (BR.stage === s.id ? ' is-on' : '') + (k ? '' : ' is-zero'), 'data-stage': s.id, 'aria-pressed': String(BR.stage === s.id), title: `${s.label}: ${k}`,
        onclick: () => { if (s.id === 'merged') { BR.prTab = 'merged'; BR.stage = null; } else BR.stage = BR.stage === s.id ? null : s.id; renderPrs(); } },
      h('span', { class: 'stg__bar' }), h('em', null, h('b', null, String(k)), ' ' + s.short));
      b.style.setProperty('--n', String(Math.max(k, 0.6)));
      return b;
    }));
  }
  const body = $('#prBody');
  const kids = [];
  if (off) kids.push(h('div', { class: 'empty' }, 'The GitHub read is off, so your pull requests are not shown here. It is turned on in config/dashboard-github.'));
  else if (p.status === 'error' && !mine.length && !asked.length) kids.push(h('div', { class: 'empty' }, `Could not read GitHub: ${p.error || 'no answer'}. Trying again within 2 minutes.`));
  else if (BR.prTab === 'asked') {
    if (!asked.length) kids.push(h('div', { class: 'empty' }, 'Nobody is waiting on a review from you.'));
    kids.push(...[...asked].sort((a, b) => (b.age_days || 0) - (a.age_days || 0)).map((x) => prRow(x, true)));
    kids.push(prDismissedFold(p));
  } else if (BR.prTab === 'merged') {
    if (!merged.length) kids.push(h('div', { class: 'empty' }, 'Nothing merged today yet.'));
    kids.push(...merged.map(mergedRow));
  } else if (!mine.length) kids.push(h('div', { class: 'empty' }, p.checked_at ? 'No open PRs. A new one shows here within 2 minutes of opening.' : 'Reading your PRs from GitHub…'));
  else {
    const need = mine.filter((x) => x.need);
    if (need.length && !BR.stage) {
      const sent = need.filter((x) => x.with_firstmate && !x.with_firstmate.acknowledged).length;
      kids.push(h('div', { class: 'prg prg--need' }, 'Needs you ', h('span', { class: 'n' }, String(need.length - sent)), sent ? h('span', { class: 'prg__x' }, ` · ${sent} with Firstmate`) : null));
      kids.push(...need.map((x) => prRow(x, false)));
    }
    for (const s of PR_STAGES) {
      if (s.id === 'merged') continue;
      const g = mine.filter((x) => x.stage === s.id && (BR.stage ? BR.stage === s.id : !x.need));
      if (!g.length) continue;
      kids.push(h('div', { class: 'prg' }, h('span', { class: 'dot stg--' + s.id }), s.label + ' ', h('span', { class: 'n' }, String(g.length))));
      kids.push(...g.map((x) => prRow(x, false)));
    }
  }
  if (BR.prTab === 'mine' && !off) kids.push(prDismissedFold(p));
  const rows = kids.flat().filter(Boolean);
  // A live read that would move the rows waits while the captain is working in the list.
  const sig = [BR.prTab, BR.stage, ...rows.map((k) => k.dataset.pr || k.className)].join('|');
  if (live && BR.prSig && sig !== BR.prSig && prHold.on()) BR.prHeld = true;
  else { BR.prSig = sig; BR.prHeld = false; keepFocus(body, () => placePrRows(body, rows)); }
  if (BR.focus) { const f = body.querySelector(`[data-f="${BR.focus}"]`); BR.focus = null; f?.focus({ preventScroll: true }); }
  cutSoon(body);
  const foot = [];
  if (off) foot.push(h('span', null, 'GitHub read off'));
  else {
    foot.push(h('span', { title: 'Refreshes every 2 minutes, and when a worker reports a PR' }, p.checked_at ? `Checked on GitHub ${short(NOW() - Date.parse(p.checked_at))} ago` : 'Checking GitHub'));
    if (p.status === 'error') foot.push(h('span', { class: 'warn' }, ' · last read failed'));
    if ((p.capped || []).length) foot.push(h('span', { class: 'warn' }, ` · showing the first 200 of ${p.capped.map((c) => (c === 'mine' ? 'yours' : 'asked of you')).join(' and ')}`));
  }
  $('#prFoot').replaceChildren(...foot);
}

/* ---------- Crew ---------- */
const crewRank = (look, w) => (look === 'blocked' ? 0 : look ? 1 : FmOrder.isRunning(w, NOW()) ? 2 : w.state === 'waiting' ? 3 : 4);
function stepper(w, look) {
  const k = STEPS[w.kind === 'scout' ? 'scout' : 'ship'];
  const fallback = w.state === 'done' ? (w.kind === 'scout' ? 'report' : 'pr') : 'started';
  const i = k.at[w.stage] ?? k.at[fallback] ?? 0;
  return h('span', { class: 'step s-' + (look === 'silent' ? 'waiting' : look || w.state), role: 'img', 'aria-label': `Step ${i + 1} of ${k.names.length}: ${k.names[i]}`, title: k.names.map((s, j) => (j === i ? `[${s}]` : s)).join(' → ') },
    k.names.map((_, j) => h('i', { class: j < i ? 'd' : j === i ? 'c' : '' })));
}
// Text that may not fit its row is cut at the last whole word that fits, so an id such as ACME-21589
// or acme/web#5412 is never split; the cut-off rest stays in the page for screen readers, and the
// full text is on hover. One pass restores every cut in a pane, reads every width, then writes.
function cut(content, cls = '') {
  const el = h('span', { class: ('cut ' + cls).trim() }, content);
  el.cutParts = [...el.childNodes];
  return el;
}
const CUT = { font: new Map(), ctx: null, roots: new Set(), raf: 0 };
function measureWith(el) {
  const cs = getComputedStyle(el);
  const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  if (!CUT.ctx) CUT.ctx = document.createElement('canvas').getContext('2d');
  let m = CUT.font.get(font);
  if (!m) {
    const cache = new Map();
    m = (s) => { let w = cache.get(s); if (w == null) { CUT.ctx.font = font; w = CUT.ctx.measureText(s).width; if (cache.size > 4000) cache.clear(); cache.set(s, w); } return w; };
    CUT.font.set(font, m);
  }
  return m;
}
function fitCuts(root) {
  const els = [...root.querySelectorAll('.cut, .so__t')].filter((el) => el.isConnected);
  for (const el of els) {
    if (el.classList.contains('so__t')) { if (!el.cutParts) el.cutParts = [...el.childNodes]; el.classList.add('cut'); }
    if (el.dataset.cut) { el.replaceChildren(...el.cutParts); delete el.dataset.cut; }
  }
  const jobs = els.map((el) => {
    if (!el.offsetParent || getComputedStyle(el).whiteSpace !== 'nowrap') return null;
    const width = el.clientWidth;
    if (el.scrollWidth <= width + 0.5) return null;
    const measure = measureWith(el);
    const tokens = el.cutParts.flatMap((n) => (n.nodeType === 3 ? n.textContent.split(/(\s+)/).filter(Boolean).map((s) => ({ s, w: measure(s) })) : [{ n, s: n.textContent, w: n.getBoundingClientRect().width }]));
    return { el, width, tokens, measure };
  }).filter(Boolean);
  for (const { el, width, tokens, measure } of jobs) {
    const room = width - measure('…') - 1;
    let used = 0, k = 0;
    for (; k < tokens.length; k++) { if (used + tokens[k].w > room) break; used += tokens[k].w; }
    while (k > 0 && /^[\s,;:·–-]+$/.test(tokens[k - 1].s)) k--;
    if (!k) continue;
    const full = el.cutParts.map((n) => n.textContent).join('');
    const shown = tokens.slice(0, k).map((t) => t.n || t.s);
    if (typeof shown[k - 1] === 'string') shown[k - 1] = shown[k - 1].replace(/[,;:·–-]+$/, '');
    const rest = tokens.slice(k).map((t) => t.s).join('');
    el.replaceChildren(...shown.map((x) => (typeof x === 'string' ? document.createTextNode(x) : x)), h('span', { class: 'cut__rest' }, rest));
    el.dataset.cut = '1';
    if (!el.title) el.title = full;
  }
  for (const el of els) if (!el.dataset.cut && el.classList.contains('cut') && !el.classList.contains('so__t')) el.removeAttribute('title');
}
function cutSoon(root) {
  if (root) CUT.roots.add(root);
  if (CUT.raf) return;
  CUT.raf = requestAnimationFrame(() => { CUT.raf = 0; const roots = [...CUT.roots]; CUT.roots.clear(); for (const r of roots) fitCuts(r); });
}
// A worker's line as text and short link chips: no raw URL or [pr=] marker reaches the row, and the PR
// the row already shows on its right is not chipped twice.
function lineParts(text, skip) {
  return FmLayout.parseLine(text, { skip }).map((p) => (p.t === 'text' ? p.v
    : p.t === 'file' ? h('button', { type: 'button', class: 'inline-file', title: p.path, 'data-label': p.label, onclick: (e) => { e.stopPropagation(); openFile(p.path); } }, ico('file', 'ico--xs'), p.label)
      : p.dup ? p.label : h('a', { class: 'inline-ref', href: p.url, target: '_blank', rel: 'noopener', title: p.url, 'data-label': p.label }, p.label)));
}
const homeName = (hm) => (hm.kind === 'main' ? 'Firstmate' : hm.label);
// Why a row needs a look, or what an ended or idle row is doing, in place of its progress line.
function lookReason(w, look, note, hm) {
  const who = homeName(hm);
  if (look === 'blocked') return w.question || w.detail || 'Waiting on your answer';
  if (look === 'stuck') return `${w.stuck || 'It reported a snag'} · ${who} is untangling it`;
  if (look === 'unknown') return `${who} could not read its state${w.detail && w.detail !== 'State unknown' ? ': ' + w.detail : ''}`;
  if (look === 'silent') return `No sign of life lately${note || w.detail ? ': last said ' + (note ? note.note : w.detail) : ''}`;
  if (look === 'ended') return w.stuck ? `Closed with a snag: ${w.stuck}` : `Its session has closed${note ? ': last said ' + note.note : ''}`;
  if (look === 'idle') return `Idle at its prompt${note ? ': last said ' + note.note : ''}`;
  return w.detail;
}
// The word a row shows: a look, else ended or idle (order.cjs crewState), else its plain state.
const rowLook = (w) => { const k = FmOrder.crewState(w, NOW()); return LOOK_TIP[k] ? k : null; };
function workerRow(w, hm, look, withHome) {
  const t = NOW();
  const seen = Date.parse(w.active_at || w.last_event_at || '');
  const pr = w.pr ? prRefOf(w.pr) || 'PR' : null;
  const open = BR.open.has(w.id);
  const note = (w.notes || [])[0];
  const shownLook = rowLook(w);
  const line = shownLook ? lookReason(w, shownLook, note, hm) : w.detail || (note ? note.note : '');
  let life = null;
  if (Number.isFinite(seen)) {
    life = look === 'silent' ? h('span', { class: 'age a2' }, `quiet ${short(t - seen)}`)
      : h('span', { class: 'age a1' }, w.state === 'working' && !shownLook ? `active ${short(t - seen) === 'now' ? 'now' : short(t - seen) + ' ago'}` : `${short(t - seen)} ago`);
  }
  const el = h('div', {
    class: `wk s-${w.state}${shownLook ? ' look-' + shownLook : ''}${open ? ' is-open' : ''}`, 'data-key': `${hm.id}/${w.id}`, 'data-w': w.id,
    onmouseenter: () => linkRows(w.pr && `#prBody [data-pr="${CSS.escape(w.pr)}"]`, true), onmouseleave: () => linkRows(w.pr && `#prBody [data-pr="${CSS.escape(w.pr)}"]`, false),
  },
  h('button', { type: 'button', class: 'wk__hit', 'aria-expanded': String(open), 'aria-label': `${w.title}: ${open ? 'hide' : 'show'} its timeline`, onclick: () => { if (open) BR.open.delete(w.id); else BR.open.add(w.id); renderCrew(); } }),
  h('div', { class: 'wk__t' }, withHome ? h('span', { class: 'homechip' }, hm.kind === 'main' ? 'Firstmate' : hm.label) : null, cut(w.title), w.kind === 'scout' ? h('span', { class: 'pill ghost' }, 'scout') : null),
  h('div', { class: 'wk__r' }, h('span', { class: 'state s-' + (shownLook || w.state), title: LOOK_TIP[shownLook] || null }, LOOK_WORD[shownLook || w.state] || 'Waiting')),
  h('div', { class: 'wk__st' }, stepper(w, look), cut(lineParts(line, [w.pr]), 'wk__line' + (shownLook ? ' wk__why' : '')),
    pr ? h('a', { class: 'ref', href: w.pr, target: '_blank', rel: 'noopener', title: 'Open the PR' }, pr) : null, life));
  if (open) {
    el.append(h('div', { class: 'tl' },
      (w.notes || []).length ? w.notes.map((n) => h('div', null, h('b', null, n.at ? time(Date.parse(n.at)) : ''), h('span', null, `${n.state}: ${n.note}`))) : h('div', null, h('b'), h('span', null, 'No status lines yet.')),
      h('div', null, h('b'), h('span', null, h('button', { type: 'button', class: 'linkbtn', onclick: () => window.FmFleet.open(w.id) }, 'Show its details'),
        w.state === 'blocked' && w.ask ? [' · ', h('button', { type: 'button', class: 'linkbtn', onclick: () => { location.hash = w.ask; } }, 'Answer its question')] : null))));
  }
  return el;
}
function renderCrew() {
  const f = S.snap && S.snap.fleet;
  const pane = $('#paneCrew');
  if (!f) { pane.hidden = true; return; }
  pane.hidden = false;
  const t = NOW();
  const all = f.homes.flatMap((hm) => hm.workers.map((w) => ({ w, hm, look: FmOrder.workerLook(w, t) })));
  $('#crewSub').textContent = plural(all.filter((x) => FmOrder.isLive(x.w)).length, 'worker');
  const seg = (id, label) => h('button', { type: 'button', 'data-crew': id, 'aria-pressed': String(BR.crew === id), onclick: () => { BR.crew = id; store.set('crew-show', id); renderCrew(); } }, label);
  $('#crewSeg').replaceChildren(seg('all', 'All'), seg('running', 'Running'), seg('look', 'Needs you'));
  const sort = (xs) => xs.sort((a, b) => crewRank(a.look, a.w) - crewRank(b.look, b.w) || String(a.w.since || '').localeCompare(String(b.w.since || '')));
  const shown = (x) => (BR.crew === 'running' ? FmOrder.isRunning(x.w, t) : BR.crew === 'look' ? x.look === 'blocked' : true);
  const kids = [];
  const many = f.homes.length > 1;
  // Only a worker waiting on the captain's answer is pinned; a snag, an unclear state or a quiet
  // worker sorts first in its own home, whose to check it is; an ended session is listed last, folded.
  const mine = sort(all.filter((x) => x.look === 'blocked'));
  const ended = sort(all.filter((x) => !x.look && !FmOrder.isLive(x.w)));
  if (mine.length && BR.crew !== 'running') {
    kids.push(h('div', { class: 'hm hm--look' }, h('span', { class: 'hm__l' }, 'Needs you ', h('span', { class: 's' }, String(mine.length))), h('span', { class: 'grow' }),
      h('span', { class: 's hm__r' }, 'its work waits on your answer')));
    kids.push(...mine.map((x) => workerRow(x.w, x.hm, x.look, many)));
  }
  const idle = [];
  if (BR.crew !== 'look') {
    for (const hm of f.homes) {
      const ws = sort(all.filter((x) => x.hm === hm && x.look !== 'blocked' && FmOrder.isLive(x.w) && shown(x)));
      const run = ws.filter((x) => FmOrder.isRunning(x.w, t)).length;
      if (!ws.length && hm.reachable) {
        if (!hm.workers.some(FmOrder.isLive) && BR.crew === 'all') idle.push(hm);
        continue;
      }
      const sub = !hm.reachable ? hm.reason || 'not answering' : `${run} running${ws.length - run ? ` · ${ws.length - run} other` : ''}`;
      kids.push(h('div', { class: 'hm' + (hm.reachable ? '' : ' is-off') }, h('span', { class: 'hm__sq' }),
        h('span', { class: 'hm__l', title: hm.scope || null, 'aria-label': hm.scope ? `${homeName(hm)}: ${hm.scope}` : null }, homeName(hm)),
        h('span', { class: 'grow' }), h('span', { class: 's hm__r' + (hm.reachable ? '' : ' warn') }, sub)));
      kids.push(...ws.map((x) => workerRow(x.w, x.hm, x.look, false)));
    }
  }
  if (idle.length) {
    kids.push(h('div', { class: 'hm hm--idle' }, h('span', { class: 'hm__l' }, 'Resting'),
      h('span', { class: 's hm__r' }, idle.map((hm, i) => [i ? ', ' : '', h('span', { title: hm.scope || null, 'aria-label': hm.scope ? `${homeName(hm)}: ${hm.scope}` : null }, homeName(hm))]))));
  }
  if (ended.length && BR.crew === 'all') {
    const open = BR.endedOpen === true;
    kids.push(h('button', { type: 'button', class: 'hm hm--ended', 'aria-expanded': String(open), title: LOOK_TIP.ended, onclick: () => { BR.endedOpen = !open; renderCrew(); } },
      h('span', { class: 'hm__l' }, `${open ? '▾' : '▸'} Ended `, h('span', { class: 's' }, String(ended.length))), h('span', { class: 'grow' }), h('span', { class: 's hm__r' }, 'sessions that have closed')));
    if (open) kids.push(...ended.map((x) => workerRow(x.w, x.hm, x.look, many)));
  }
  if (!kids.length) kids.push(h('div', { class: 'empty' }, BR.crew === 'look' ? 'No crew wait on you.' : 'Nothing running.'));
  const body = $('#crewBody');
  keepFocus(body, () => body.replaceChildren(...kids));
  cutSoon(body);
}
// At 1280 px and up every sign-off row belongs on the first screen: when the rows do not all fit, the
// question stage and the rows tighten a step at a time.
function fitMove() {
  const pane = $('#paneMove'), body = $('#moveBody');
  pane.removeAttribute('data-fit');
  if (!bridgeOn() || getComputedStyle(body).overflowY === 'visible') return;
  const rows = $$('#grp-signoff article.so');
  if (!rows.length) return;
  const fits = () => rows[rows.length - 1].getBoundingClientRect().bottom - body.getBoundingClientRect().top + body.scrollTop <= body.clientHeight;
  for (const step of ['1', '2', '3']) { if (fits()) return; pane.dataset.fit = step; }
}
// While the move pane scrolls inside itself and a sign-off is below what shows, a bar at the pane's foot
// says what waits there, so a sign-off is never out of sight.
function updateSoJump({ refit = true } = {}) {
  if (refit) fitMove();
  const jump = $('#soJump');
  const body = $('#moveBody');
  const head = $('#grp-signoff');
  const last = $$('#grp-signoff article.so').pop() || head;
  const c = S.snap ? bridgeCounts() : null;
  const below = last && body && getComputedStyle(body).overflowY !== 'visible' && last.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom + 1;
  jump.hidden = !(c && c.signoff && below);
  if (jump.hidden) return;
  const oldest = Date.parse(c.signoff_oldest);
  jump.classList.toggle('is-old', c.signoff_old > 0);
  jump.replaceChildren(ico('down', 'ico--sm'), `${c.signoff} to sign off${c.signoff_old ? ` · ${c.signoff_old} over a day` : ''}`,
    Number.isFinite(oldest) ? h('span', { class: 'age ' + ageCls(NOW() - oldest) }, `oldest ${short(NOW() - oldest)}`) : null);
  jump.onclick = () => head.scrollIntoView({ block: 'start', behavior: reduced() ? 'instant' : 'smooth' });
}
function renderBridge({ live = false } = {}) { if (!S.snap) return; renderCounters(); renderMove(); renderPrs({ live }); renderCrew(); updateSoJump(); }

/* ================= init ================= */
async function init() {
  const p = new URLSearchParams(location.hash.startsWith('#Q') ? '' : location.hash.slice(1));
  const de = document.documentElement;
  setTheme(p.get('theme') || store.get('theme', null) || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  if (p.get('motion')) de.dataset.motion = p.get('motion');
  S.mode = p.get('mode') === 'all' ? 'all' : 'focus';
  initFolds();
  initHolds();
  window.FmFleet.init({
    h, ico, store, foldOf, setFold, reduced, setView, time,
    goWorker: (id) => goWorker(id),
    showBacklog: (title) => { setView('backlog'); $('#blSearch').value = title; S.blQuery = title; renderBacklog(); },
    widgets: () => $('#view-now').classList.contains('is-widgets'),
  });
  // At 1280 px and up the Now panes are widgets the captain can move and resize; below, they stack.
  window.FmLayout.init({
    store, announce, toast,
    onResize: (id) => { if (id === 'move') updateSoJump(); else if (id === 'prs') cutSoon($('#prBody')); else if (id === 'crew') cutSoon($('#crewBody')); },
    onReset: () => window.FmFleet.resetZoom(),
  });
  de.dataset.bridge = String($('#app').clientWidth >= 1280);
  window.FmLayout.enable(bridgeOn());
  new ResizeObserver(() => {
    const w = $('#app').clientWidth, bridge = String(w >= 1280);
    de.dataset.narrow = String(w <= 980);
    if (de.dataset.bridge !== bridge) {
      de.dataset.bridge = bridge;
      window.FmLayout.enable(bridgeOn());
      window.FmFleet.update();
      if (S.snap) { renderSignoff(); renderQueue(); if (!hardAsks().length) renderNow(); }
    }
    renderDock(); updateSoJump();
    cutSoon($('#prBody')); cutSoon($('#crewBody')); cutSoon($('#moveBody'));
  }).observe($('#app'));
  $('#moveBody').addEventListener('scroll', () => updateSoJump({ refit: false }), { passive: true });
  // The drawer lies over the end of the pane, so the pane gets that much more to scroll and Send can clear it.
  new ResizeObserver(() => {
    const over = S.drawer ? $('#moveRail').offsetHeight + 12 + 'px' : '';
    Object.assign($('#moveBody').style, { paddingBottom: over, scrollPaddingBottom: over });
  }).observe($('#moveRail'));
  if (p.get('v')) setView(p.get('v'), { silent: true });
  try {
    const res = await fetch('/api/state');
    if (res.ok) sync(await res.json());
  } catch { setOffline(true); }
  connect();
}
init();
})();
